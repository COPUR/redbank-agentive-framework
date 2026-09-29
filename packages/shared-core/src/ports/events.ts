/**
 * Port: the event backbone (CDC events, audit events, agent hand-offs).
 *
 * Adapters:
 *   - `InMemoryEventBus`  process-local, records history (mock mode, tests)
 *   - Kafka (AWS MSK)     target adapter, see docs/IMPLEMENTATION_STATUS.md
 */
export interface DomainEvent<T = unknown> {
    id: string;
    topic: string;
    type: string;
    occurredAt: string;
    producer: string;
    /** Partition key (e.g. the aggregate id). */
    key?: string;
    payload: T;
}

export type EventHandler<T = unknown> = (event: DomainEvent<T>) => void | Promise<void>;

export interface PublishOptions {
    key?: string;
}

export interface SubscribeOptions {
    groupId?: string;
}

export interface EventBus {
    readonly name: string;
    publish<T>(topic: string, type: string, payload: T, options?: PublishOptions): Promise<DomainEvent<T>>;
    /** Returns an unsubscribe function. */
    subscribe<T = unknown>(topic: string, handler: EventHandler<T>, options?: SubscribeOptions): Promise<() => void>;
    close(): Promise<void>;
}

/** Well-known topics. Kept in one place so producers and consumers cannot drift. */
export const Topics = {
    CMDB_CDC: 'redbank.cmdb.cdc',
    AGENT_AUDIT: 'redbank.agents.audit',
    COMPLIANCE_INCIDENTS: 'redbank.compliance.incidents',
    HITL_DECISIONS: 'redbank.hitl.decisions',
    WORKFLOW_EVENTS: 'redbank.workflows.events',
    /** Events a subscriber failed to process, with the error: nothing is dropped silently. */
    DEAD_LETTER: 'redbank.deadletter'
} as const;

/** Payload published on `Topics.DEAD_LETTER` when a handler throws. */
export interface DeadLetter {
    /** The event that could not be processed, verbatim. */
    event: DomainEvent;
    /** Consumer (service) whose handler failed. */
    consumer: string;
    error: string;
    failedAt: string;
}

/**
 * Standard handling of a failing subscriber, shared by the bus adapters: log, count,
 * and publish the event with the error on the dead-letter topic (never for dead
 * letters themselves, so a broken dead-letter consumer cannot loop).
 */
export async function deadLetter(bus: EventBus, event: DomainEvent, error: unknown, consumer: string, now: () => Date = () => new Date()): Promise<DomainEvent<DeadLetter> | undefined> {
    if (event.topic === Topics.DEAD_LETTER) return undefined;
    const payload: DeadLetter = { event, consumer, error: error instanceof Error ? error.message : String(error), failedAt: now().toISOString() };
    try {
        return await bus.publish(Topics.DEAD_LETTER, 'event.dead-lettered', payload, { key: event.key ?? event.id });
    } catch {
        return undefined;
    }
}

export type Topic = (typeof Topics)[keyof typeof Topics];
