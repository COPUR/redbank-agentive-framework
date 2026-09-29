import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { errorMessage } from '../../errors';
import { JsonHttpClient } from '../../http/client';
import { RemoteCallError } from '../../http/errors';
import type { Logger } from '../../logger';
import { metrics } from '../../metrics';
import { deadLetter, type DomainEvent, type EventBus, type EventHandler, type PublishOptions, type SubscribeOptions } from '../../ports/events';
import type { FetchLike } from '../llm/openai_compatible';

const kafkaDeadLetters = metrics.counter('events_dead_lettered_total', 'Events whose handler failed and were dead-lettered', ['bus', 'topic']);

export interface KafkaRestEventBusOptions {
    /** Kafka REST proxy (Confluent REST Proxy v2 API), e.g. https://kafka-rest.redbank.local */
    baseUrl: string;
    producer: string;
    /** `user:password` basic auth or a bearer token. */
    token?: string;
    /** Default consumer group prefix; each subscription gets `<prefix>-<topic>` unless `groupId` is given. */
    groupPrefix?: string;
    /** Poll interval for subscriptions. */
    pollIntervalMs?: number;
    fetchImpl?: FetchLike;
    logger?: Logger;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
}

const RecordsSchema = z.array(z.object({ topic: z.string(), key: z.unknown().optional(), value: z.unknown(), partition: z.number().optional(), offset: z.number().optional() }));
const ConsumerSchema = z.object({ instance_id: z.string(), base_uri: z.string() });

interface Subscription {
    topic: string;
    handler: EventHandler<unknown>;
    consumerUri: string;
    stopped: boolean;
    loop: Promise<void>;
}

/**
 * `EventBus` over the Kafka REST proxy in front of AWS MSK.
 *
 *   publish   `POST /topics/{topic}` (JSON records with the event key for partitioning)
 *   subscribe creates a consumer instance in a group, subscribes, and polls
 *             `GET …/records` on an interval; each record becomes a `DomainEvent`
 *
 * Chosen for the interim because it needs no native client; the target is a
 * proper Kafka client with IAM auth, behind the same port.
 */
export class KafkaRestEventBus implements EventBus {
    readonly name = 'kafka-rest';
    private readonly client: JsonHttpClient;
    private readonly subscriptions = new Set<Subscription>();
    private readonly sleep: (ms: number) => Promise<void>;
    private closed = false;

    constructor(private readonly options: KafkaRestEventBusOptions) {
        const headers: Record<string, string> = {};
        if (options.token) headers.authorization = options.token.includes(':') ? `Basic ${Buffer.from(options.token, 'utf8').toString('base64')}` : `Bearer ${options.token}`;
        this.client = new JsonHttpClient({ baseUrl: options.baseUrl, headers, timeoutMs: 15_000, retries: 2, fetchImpl: options.fetchImpl });
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    async publish<T>(topic: string, type: string, payload: T, options: PublishOptions = {}): Promise<DomainEvent<T>> {
        if (this.closed) throw new Error('Event bus is closed');
        const event: DomainEvent<T> = {
            id: randomUUID(),
            topic,
            type,
            occurredAt: (this.options.now?.() ?? new Date()).toISOString(),
            producer: this.options.producer,
            key: options.key,
            payload
        };
        await this.client.request('POST', `/topics/${encodeURIComponent(topic)}`, { records: [{ key: options.key ?? null, value: event }] }, undefined, 'application/vnd.kafka.json.v2+json');
        this.options.logger?.info(`[Kafka] Published '${type}' to topic '${topic}'`, { key: options.key });
        return event;
    }

    async subscribe<T = unknown>(topic: string, handler: EventHandler<T>, options: SubscribeOptions = {}): Promise<() => void> {
        if (this.closed) throw new Error('Event bus is closed');
        const groupId = options.groupId ?? `${this.options.groupPrefix ?? this.options.producer}-${topic}`;
        const instance = `${this.options.producer}-${randomUUID().slice(0, 8)}`;
        const consumer = await this.client.request(
            'POST',
            `/consumers/${encodeURIComponent(groupId)}`,
            { name: instance, format: 'json', 'auto.offset.reset': 'earliest', 'auto.commit.enable': 'true' },
            ConsumerSchema,
            'application/vnd.kafka.v2+json'
        );
        const consumerUri = new URL(consumer.base_uri).pathname;
        await this.client.request('POST', `${consumerUri}/subscription`, { topics: [topic] }, undefined, 'application/vnd.kafka.v2+json');
        this.options.logger?.info(`[Kafka] Consumer ${instance} of group ${groupId} subscribed to '${topic}'`);

        const subscription: Subscription = { topic, handler: handler as EventHandler<unknown>, consumerUri, stopped: false, loop: Promise.resolve() };
        subscription.loop = this.poll(subscription);
        this.subscriptions.add(subscription);
        return () => {
            subscription.stopped = true;
        };
    }

    private async poll(subscription: Subscription): Promise<void> {
        while (!subscription.stopped && !this.closed) {
            try {
                const records = await this.client.request('GET', `${subscription.consumerUri}/records?timeout=1000&max_bytes=1048576`, undefined, RecordsSchema);
                for (const record of records) {
                    const event = toEvent(record.value, record.topic, record.key);
                    try {
                        await subscription.handler(event);
                    } catch (error) {
                        this.options.logger?.error(`[Kafka] Handler for '${subscription.topic}' failed; event ${event.id} dead-lettered`, { error });
                        kafkaDeadLetters.inc({ bus: this.name, topic: subscription.topic });
                        await deadLetter(this, event, error, this.options.producer);
                    }
                }
            } catch (error) {
                if (error instanceof RemoteCallError && error.status === 404) {
                    this.options.logger?.warn(`[Kafka] Consumer instance for '${subscription.topic}' expired; subscription stopped`);
                    subscription.stopped = true;
                    break;
                }
                this.options.logger?.warn(`[Kafka] Poll of '${subscription.topic}' failed: ${errorMessage(error)}`);
            }
            await this.sleep(this.options.pollIntervalMs ?? 1_000);
        }
        try {
            await this.client.request('DELETE', subscription.consumerUri, undefined, undefined, 'application/vnd.kafka.v2+json');
        } catch {
            // The proxy garbage-collects idle instances; a failed delete is not a problem.
        }
        this.subscriptions.delete(subscription);
    }

    async close(): Promise<void> {
        this.closed = true;
        for (const subscription of this.subscriptions) subscription.stopped = true;
        await Promise.allSettled(Array.from(this.subscriptions).map((subscription) => subscription.loop));
    }
}

function toEvent(value: unknown, topic: string, key: unknown): DomainEvent {
    const record = (value ?? {}) as Partial<DomainEvent>;
    return {
        id: typeof record.id === 'string' ? record.id : randomUUID(),
        topic: typeof record.topic === 'string' ? record.topic : topic,
        type: typeof record.type === 'string' ? record.type : 'unknown',
        occurredAt: typeof record.occurredAt === 'string' ? record.occurredAt : new Date().toISOString(),
        producer: typeof record.producer === 'string' ? record.producer : 'unknown',
        key: typeof key === 'string' ? key : record.key,
        payload: 'payload' in record ? record.payload : value
    };
}
