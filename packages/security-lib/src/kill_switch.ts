import { randomUUID } from 'node:crypto';
import type { EventBus, Logger } from '@redbank/shared-core';
import { metrics, Topics } from '@redbank/shared-core';

const executions = metrics.counter('killswitch_executions_total', 'Kill-switch procedures executed', ['neutralised']);
const stepOutcomes = metrics.counter('killswitch_steps_total', 'Kill-switch step outcomes', ['step', 'status']);

/**
 * Autonomous incident response for a rogue agent.
 *
 * The kill switch is an orchestration over four ports so that the real
 * integrations (Istio/SPIFFE, Kubernetes, Kafka admin, the vector store) can
 * be added without touching the procedure. Every step is attempted even if a
 * previous one failed: partial containment beats no containment, and the
 * report says exactly what happened.
 */
export interface KillSwitchTarget {
    agentId: string;
    /** Kubernetes Deployment (or other workload) name. */
    workload: string;
    namespace?: string;
    spiffeId: string;
}

export interface StepOutcome {
    status: 'ok' | 'skipped';
    detail: string;
}

export interface IdentityRevoker {
    readonly name: string;
    /** Revoke the workload identity in the mesh so mTLS peers reject it. */
    revoke(spiffeId: string): Promise<StepOutcome>;
}

export interface WorkloadController {
    readonly name: string;
    scaleToZero(workload: string, namespace?: string): Promise<StepOutcome>;
}

export interface EventSeverer {
    readonly name: string;
    /** Close producers/consumers and revoke topic ACLs for the agent. */
    sever(agentId: string): Promise<StepOutcome>;
}

export interface MemoryFreezer {
    readonly name: string;
    /** Put the agent's long-term memory (vector store namespace) in read-only audit mode. */
    freeze(agentId: string): Promise<StepOutcome>;
}

export type KillSwitchStep = 'revoke-identity' | 'scale-to-zero' | 'sever-events' | 'freeze-memory';

export interface KillSwitchStepResult {
    step: KillSwitchStep;
    adapter: string;
    status: 'ok' | 'failed' | 'skipped';
    detail: string;
    durationMs: number;
}

export interface KillSwitchReport {
    incidentId: string;
    target: KillSwitchTarget;
    reason: string;
    triggeredBy: string;
    startedAt: string;
    finishedAt: string;
    steps: KillSwitchStepResult[];
    /** True when identity revocation and scale-to-zero both succeeded. */
    neutralised: boolean;
}

export interface KillSwitchDeps {
    identity: IdentityRevoker;
    workload: WorkloadController;
    events: EventSeverer;
    memory: MemoryFreezer;
    logger: Logger;
    /** Publishes the incident report to `Topics.COMPLIANCE_INCIDENTS` when provided. */
    eventBus?: EventBus;
    now?: () => Date;
    idGenerator?: () => string;
}

export class KillSwitch {
    constructor(private readonly deps: KillSwitchDeps) {}

    async execute(target: KillSwitchTarget, reason: string, triggeredBy: string): Promise<KillSwitchReport> {
        const log = this.deps.logger;
        const incidentId = this.deps.idGenerator?.() ?? randomUUID();
        const startedAt = this.now();

        log.error('=======================================================');
        log.error('[KILL SWITCH] AUTONOMOUS INCIDENT RESPONSE INITIATED');
        log.error(`Incident: ${incidentId} | Triggered by: ${triggeredBy}`);
        log.error(`Target: ${target.agentId} (${target.workload}) | SPIFFE ID: ${target.spiffeId}`);
        log.error(`Reason: ${reason}`);
        log.error('=======================================================');

        const steps: KillSwitchStepResult[] = [];
        steps.push(await this.run('revoke-identity', this.deps.identity.name, `Identity revocation: revoking SPIFFE ID [${target.spiffeId}] at the service mesh`, () => this.deps.identity.revoke(target.spiffeId)));
        steps.push(await this.run('scale-to-zero', this.deps.workload.name, `Runtime kill: scaling workload [${target.workload}] to 0 replicas`, () => this.deps.workload.scaleToZero(target.workload, target.namespace)));
        steps.push(await this.run('sever-events', this.deps.events.name, `Event severing: closing event-backbone connections for [${target.agentId}]`, () => this.deps.events.sever(target.agentId)));
        steps.push(await this.run('freeze-memory', this.deps.memory.name, `Memory freeze: setting vector-store namespace of [${target.agentId}] to audit-only`, () => this.deps.memory.freeze(target.agentId)));

        const neutralised = steps.filter((step) => step.step === 'revoke-identity' || step.step === 'scale-to-zero').every((step) => step.status === 'ok');
        const report: KillSwitchReport = { incidentId, target, reason, triggeredBy, startedAt, finishedAt: this.now(), steps, neutralised };
        executions.inc({ neutralised });
        for (const step of steps) stepOutcomes.inc({ step: step.step, status: step.status });

        if (neutralised) {
            log.error(`[KILL SWITCH] Agent ${target.agentId} has been neutralised.`);
        } else {
            log.error(`[KILL SWITCH] Containment INCOMPLETE for ${target.agentId}; manual intervention required.`, {
                failed: steps.filter((step) => step.status !== 'ok').map((step) => `${step.step}:${step.status}`)
            });
        }

        if (this.deps.eventBus) {
            try {
                await this.deps.eventBus.publish(Topics.COMPLIANCE_INCIDENTS, 'killswitch.executed', report, { key: target.agentId });
            } catch (error) {
                log.warn('[KILL SWITCH] Failed to publish incident report', { error });
            }
        }
        return report;
    }

    private async run(step: KillSwitchStep, adapter: string, description: string, action: () => Promise<StepOutcome>): Promise<KillSwitchStepResult> {
        const started = Date.now();
        this.deps.logger.error(`[KILL SWITCH - ${step}] ${description}...`);
        try {
            const outcome = await action();
            const result: KillSwitchStepResult = { step, adapter, status: outcome.status, detail: outcome.detail, durationMs: Date.now() - started };
            if (outcome.status === 'skipped') this.deps.logger.warn(`[KILL SWITCH - ${step}] SKIPPED: ${outcome.detail}`);
            return result;
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.deps.logger.error(`[KILL SWITCH - ${step}] FAILED: ${detail}`);
            return { step, adapter, status: 'failed', detail, durationMs: Date.now() - started };
        }
    }

    private now(): string {
        return (this.deps.now?.() ?? new Date()).toISOString();
    }
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

export interface SimulatedKillSwitchAdapters {
    identity: IdentityRevoker;
    workload: WorkloadController;
    events: EventSeverer;
    memory: MemoryFreezer;
    /** Every simulated action, in order, for tests and demos. */
    actions: string[];
}

/** Mock-mode adapters: record what would have been done and report success. */
export function createSimulatedKillSwitchAdapters(): SimulatedKillSwitchAdapters {
    const actions: string[] = [];
    return {
        actions,
        identity: {
            name: 'simulated-istio',
            async revoke(spiffeId) {
                actions.push(`istio.revoke(${spiffeId})`);
                return { status: 'ok', detail: `AuthorizationPolicy DENY applied for ${spiffeId}; SVID revoked (simulated)` };
            }
        },
        workload: {
            name: 'simulated-kubernetes',
            async scaleToZero(workload, namespace = 'agents') {
                actions.push(`k8s.scale(${namespace}/${workload}, 0)`);
                return { status: 'ok', detail: `deployment.apps/${workload} scaled to 0 in namespace ${namespace} (simulated)` };
            }
        },
        events: {
            name: 'simulated-kafka-admin',
            async sever(agentId) {
                actions.push(`kafka.sever(${agentId})`);
                return { status: 'ok', detail: `ACLs revoked and consumer groups of ${agentId} deleted (simulated)` };
            }
        },
        memory: {
            name: 'simulated-pgvector',
            async freeze(agentId) {
                actions.push(`pgvector.freeze(${agentId})`);
                return { status: 'ok', detail: `namespace ${agentId}:* set to read-only for audit (simulated)` };
            }
        }
    };
}

/**
 * Live-mode placeholders until the Istio, Kubernetes, Kafka and database
 * adapters are implemented. They never pretend to have acted: each step is
 * reported as `skipped` with an explicit reason, and the report's
 * `neutralised` flag stays false.
 */
export function createUnconfiguredKillSwitchAdapters(): Omit<SimulatedKillSwitchAdapters, 'actions'> {
    const skipped = (what: string): StepOutcome => ({ status: 'skipped', detail: `${what} adapter not configured; see docs/IMPLEMENTATION_STATUS.md` });
    return {
        identity: { name: 'unconfigured-istio', revoke: async () => skipped('Istio/SPIFFE') },
        workload: { name: 'unconfigured-kubernetes', scaleToZero: async () => skipped('Kubernetes') },
        events: { name: 'unconfigured-kafka-admin', sever: async () => skipped('Kafka admin') },
        memory: { name: 'unconfigured-pgvector', freeze: async () => skipped('Vector store') }
    };
}
