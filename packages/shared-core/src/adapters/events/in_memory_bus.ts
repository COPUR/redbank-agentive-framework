import { randomUUID } from 'node:crypto';
import type { Logger } from '../../logger';
import { deadLetter, type DomainEvent, type EventBus, type EventHandler, type PublishOptions, type SubscribeOptions } from '../../ports/events';
import { metrics } from '../../metrics';

export interface InMemoryEventBusOptions {
    producer: string;
    logger?: Logger;
    /** Keep at most this many published events in `history`. */
    historyLimit?: number;
    now?: () => Date;
}

const deadLetters = metrics.counter('events_dead_lettered_total', 'Events whose handler failed and were dead-lettered', ['bus', 'topic']);

/**
 * Process-local `EventBus`. Handlers run in order and are awaited; a failing
 * handler is logged, its event is dead-lettered, and delivery to the others
 * continues. `history` lets tests and demos inspect what was published.
 */
export class InMemoryEventBus implements EventBus {
    readonly name = 'in-memory-bus';
    readonly history: DomainEvent[] = [];

    private readonly handlers = new Map<string, Set<EventHandler<unknown>>>();
    private closed = false;

    constructor(private readonly options: InMemoryEventBusOptions) {}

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
        this.history.push(event);
        const limit = this.options.historyLimit ?? 1_000;
        while (this.history.length > limit) this.history.shift();

        this.options.logger?.info(`[Event Bus] Published '${type}' to topic '${topic}'`, { key: options.key });
        for (const handler of Array.from(this.handlers.get(topic) ?? [])) {
            try {
                await handler(event as DomainEvent<unknown>);
            } catch (error) {
                this.options.logger?.error(`[Event Bus] Handler for '${topic}' failed; event ${event.id} dead-lettered`, { error });
                deadLetters.inc({ bus: this.name, topic });
                await deadLetter(this, event as DomainEvent<unknown>, error, this.options.producer, this.options.now);
            }
        }
        return event;
    }

    async subscribe<T = unknown>(topic: string, handler: EventHandler<T>, _options: SubscribeOptions = {}): Promise<() => void> {
        const set = this.handlers.get(topic) ?? new Set<EventHandler<unknown>>();
        set.add(handler as EventHandler<unknown>);
        this.handlers.set(topic, set);
        this.options.logger?.debug(`[Event Bus] Subscribed to topic '${topic}'`);
        return () => {
            set.delete(handler as EventHandler<unknown>);
        };
    }

    async close(): Promise<void> {
        this.closed = true;
        this.handlers.clear();
    }
}
