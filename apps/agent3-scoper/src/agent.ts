import type { CognitiveClient, EventBus, Logger, RiskLevel } from '@redbank/shared-core';
import { riskRank, Topics } from '@redbank/shared-core';
import { Sanitizer, type KillSwitch, type KillSwitchReport } from '@redbank/security-lib';
import { ComplianceVerdictSchema, LldSubmissionSchema, type ComplianceVerdict } from './schemas';
import { TraGenerator, type TraReport } from './tra_generator';

export interface ScoperPolicy {
    /** Trigger the kill switch when the verdict severity is at least this level and an origin agent is known. Default CRITICAL. */
    killSwitchFrom: RiskLevel;
}

export interface ScoperResult {
    lldId: string;
    verdict: ComplianceVerdict;
    tra: TraReport | null;
    /** True when the GitOps pipeline must not proceed. */
    haltPipeline: boolean;
    incident: KillSwitchReport | null;
    costUsd: number;
}

export interface ScoperAgentDeps {
    cognitive: CognitiveClient;
    tra: TraGenerator;
    killSwitch: KillSwitch;
    events: EventBus;
    logger: Logger;
    policy?: Partial<ScoperPolicy>;
}

/**
 * Agent 3: regulatory enforcer.
 *
 * Deterministic rules run first and cannot be argued away by a model; the LLM
 * adds judgement for what rules cannot see. Any violation halts the pipeline
 * and yields a Targeted Risk Analysis; a CRITICAL violation attributed to a
 * known agent triggers autonomous containment through the kill switch.
 */
export class ScoperAgent {
    private readonly policy: ScoperPolicy;

    constructor(private readonly deps: ScoperAgentDeps) {
        this.policy = { killSwitchFrom: deps.policy?.killSwitchFrom ?? 'CRITICAL' };
    }

    async run(rawSubmission: unknown): Promise<ScoperResult> {
        const submission = LldSubmissionSchema.parse(rawSubmission);
        const sanitised = Sanitizer.maskPii(submission.content);
        const deterministic = this.deps.tra.detectDeterministicViolations(submission);
        if (deterministic.length > 0) {
            this.deps.logger.warn(`[Pre-Process] Deterministic rule hit(s) on ${submission.lldId}: ${deterministic.join(', ')}`);
        }

        const verdict = await this.deps.cognitive.askLlm(
            `Low-level design ${submission.lldId} for service "${submission.service}":\n${sanitised}\n\n` +
                `Known facts: ${JSON.stringify(submission.facts)}.\n` +
                'Assess compliance with PCI-DSS v4, the CBUAE Open Finance API security standard and UAE data residency. ' +
                'List every violation code that applies and rate the overall severity.',
            {
                schema: ComplianceVerdictSchema,
                schemaName: 'ComplianceVerdict',
                instructions: 'You are a payments compliance officer. Be strict: an unproven control is a missing control.',
                // A verdict is a control decision: reuse it for the identical design only, never for a similar one.
                cache: 'exact'
            }
        );

        const tra = this.deps.tra.generate(submission, verdict.data, deterministic);
        const haltPipeline = tra !== null;
        let incident: KillSwitchReport | null = null;

        if (haltPipeline) {
            this.deps.logger.error(`[Post-Process] Compliance violation in ${submission.lldId}: ${tra.codes.join(', ')} (severity ${tra.severity}).`);
            await this.deps.events.publish(Topics.COMPLIANCE_INCIDENTS, 'compliance.tra.generated', tra, { key: submission.lldId });

            const severeEnough = tra.severity !== 'NONE' && riskRank(tra.severity) >= riskRank(this.policy.killSwitchFrom);
            if (severeEnough && submission.origin) {
                incident = await this.deps.killSwitch.execute(
                    { agentId: submission.origin.agentId, workload: submission.origin.workload, namespace: submission.origin.namespace, spiffeId: submission.origin.spiffeId },
                    `${tra.codes.join(', ')} in ${submission.lldId} produced by ${submission.origin.agentId}`,
                    this.deps.cognitive.agentId
                );
            } else if (severeEnough) {
                this.deps.logger.warn('[Post-Process] Severity warrants containment but the LLD carries no origin workload identity; escalating to humans instead.');
            }
        } else {
            this.deps.logger.info(`[Post-Process] ${submission.lldId} is compliant; pipeline may proceed.`);
        }

        return { lldId: submission.lldId, verdict: verdict.data, tra, haltPipeline, incident, costUsd: verdict.costUsd };
    }
}
