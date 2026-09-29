/**
 * @redbank/security-lib: Zero-Trust guards.
 *
 *   sanitizer.ts    PII masking (PAN with Luhn, IBAN with mod-97, Emirates ID, e-mail)
 *   prompt_guard.ts Prompt firewall: heuristic rules + safety-classifier adapter
 *   dpop.ts         RFC 9449 DPoP proof creation/verification (node:crypto only)
 *   kill_switch.ts  Autonomous incident response over Istio/K8s/Kafka/vector-store ports
 */
import type { Runtime } from '@redbank/shared-core';
import { InMemoryReplayCache, type JtiReplayCache } from './dpop';
import { createSimulatedKillSwitchAdapters, createUnconfiguredKillSwitchAdapters, KillSwitch, type SimulatedKillSwitchAdapters } from './kill_switch';
import { IstioIdentityRevoker, KafkaRestAdminSeverer, KubernetesWorkloadController, PgVectorMemoryFreezer } from './kill_switch_adapters';
import { CompositePromptGuard, HeuristicPromptGuard, LlmPromptGuard, type PromptGuard } from './prompt_guard';
import { Sanitizer } from './sanitizer';

export { Sanitizer, maskPii, isValidLuhn, isValidIban } from './sanitizer';
export type { PiiType, SanitizerOptions, RedactionFinding, RedactionResult } from './sanitizer';
export { HeuristicPromptGuard, LlmPromptGuard, CompositePromptGuard } from './prompt_guard';
export type { PromptGuard, GuardVerdict, ThreatCategory, HeuristicGuardOptions, LlmGuardOptions } from './prompt_guard';
export {
    verifyDpopProof,
    createDpopProof,
    computeJwkThumbprint,
    normaliseHtu,
    InMemoryReplayCache,
    DEFAULT_ALLOWED_ALGORITHMS,
    base64url,
    base64urlDecode
} from './dpop';
export type { DpopAlgorithm, DpopHeader, DpopClaims, Jwk, JtiReplayCache, VerifyDpopInput, DpopVerification, CreateDpopProofInput } from './dpop';
export { KillSwitch, createSimulatedKillSwitchAdapters, createUnconfiguredKillSwitchAdapters } from './kill_switch';
export { KubernetesWorkloadController, IstioIdentityRevoker, KafkaRestAdminSeverer, PgVectorMemoryFreezer } from './kill_switch_adapters';
export type { KubernetesOptions, IstioOptions, KafkaRestAdminOptions, PgVectorFreezerOptions } from './kill_switch_adapters';
export type {
    KillSwitchTarget,
    KillSwitchReport,
    KillSwitchStep,
    KillSwitchStepResult,
    KillSwitchDeps,
    StepOutcome,
    IdentityRevoker,
    WorkloadController,
    EventSeverer,
    MemoryFreezer,
    SimulatedKillSwitchAdapters
} from './kill_switch';

export interface SecurityRuntimeOptions {
    /** Add the LLM safety classifier behind the heuristics (live mode default: true). */
    useLlmGuard?: boolean;
    replayCache?: JtiReplayCache;
    killSwitchAdapters?: Omit<SimulatedKillSwitchAdapters, 'actions'>;
}

export interface SecurityRuntime {
    sanitizer: typeof Sanitizer;
    promptGuard: PromptGuard;
    killSwitch: KillSwitch;
    replayCache: JtiReplayCache;
    /** Present in mock mode: the recorded kill-switch actions. */
    simulatedActions?: string[];
    describe(): Record<string, string>;
}

/**
 * Composition root for the security guards, layered on a `Runtime` from
 * `@redbank/shared-core` so that the classifier shares the inference provider
 * and the FinOps ledger with the agents.
 */
export function createSecurityRuntime(runtime: Runtime, options: SecurityRuntimeOptions = {}): SecurityRuntime {
    const live = runtime.config.mode === 'live';
    const heuristics = new HeuristicPromptGuard({ logger: runtime.logger });
    const useLlmGuard = options.useLlmGuard ?? live;
    const promptGuard: PromptGuard = useLlmGuard
        ? new CompositePromptGuard([heuristics, new LlmPromptGuard({ provider: runtime.provider, agentId: runtime.config.agentId, costs: runtime.costs, logger: runtime.logger })])
        : heuristics;

    let simulatedActions: string[] | undefined;
    let adapters = options.killSwitchAdapters;
    if (!adapters) {
        if (live) {
            const { kubernetes, kafka } = runtime.config.integrations;
            const unconfigured = createUnconfiguredKillSwitchAdapters();
            const fetchImpl = runtime.fetchImpl;
            adapters = {
                identity: kubernetes ? new IstioIdentityRevoker({ ...kubernetes, policyNamespace: kubernetes.istioPolicyNamespace, fetchImpl, logger: runtime.logger }) : unconfigured.identity,
                workload: kubernetes ? new KubernetesWorkloadController({ ...kubernetes, fetchImpl, logger: runtime.logger }) : unconfigured.workload,
                events: kafka?.clusterId ? new KafkaRestAdminSeverer({ baseUrl: kafka.restUrl, clusterId: kafka.clusterId, token: kafka.token, fetchImpl, logger: runtime.logger }) : unconfigured.events,
                memory: runtime.sql ? new PgVectorMemoryFreezer({ sql: runtime.sql, logger: runtime.logger }) : unconfigured.memory
            };
            const missing = Object.entries(adapters).filter(([, adapter]) => adapter.name.startsWith('unconfigured')).map(([step]) => step);
            if (missing.length > 0) runtime.logger.warn(`[Security] Live mode: kill-switch step(s) without an integration will be reported as skipped: ${missing.join(', ')}.`);
        } else {
            const simulated = createSimulatedKillSwitchAdapters();
            simulatedActions = simulated.actions;
            adapters = simulated;
        }
    }
    const killSwitch = new KillSwitch({ ...adapters, logger: runtime.logger, eventBus: runtime.events });
    const replayCache = options.replayCache ?? new InMemoryReplayCache();

    return {
        sanitizer: Sanitizer,
        promptGuard,
        killSwitch,
        replayCache,
        simulatedActions,
        describe: () => ({
            promptGuard: promptGuard.name,
            killSwitch: `${adapters!.identity.name}, ${adapters!.workload.name}, ${adapters!.events.name}, ${adapters!.memory.name}`,
            dpopReplayCache: replayCache.constructor.name
        })
    };
}
