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
    WORKFLOW_EVENTS: 'redbank.workflows.events'
} as const;

export type Topic = (typeof Topics)[keyof typeof Topics];
