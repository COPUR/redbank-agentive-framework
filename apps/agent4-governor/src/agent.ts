import type { ApprovalDecision, CognitiveClient, EventBus, HitlManager, Logger, RiskLevel } from '@redbank/shared-core';
import { Topics } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { StrategicDecisionHelper, type DecisionOutcome } from './decision_matrix';
import { BuildAssessmentSchema, GovernanceRequestSchema, type BuildAssessment } from './schemas';

export interface GovernorPolicy {
    /** Build decisions at or above this estimated cost are HIGH risk and need a human. */
    highRiskBuildCostUsd: number;
    /** Below this score margin the decision is escalated even when cheap. */
    reviewMargin: number;
}

export type GovernanceOutcome = 'APPROVED_FOR_GITOPS' | 'REJECTED_BY_HUMAN' | 'BUY_SAAS';

/** Output of `assess()`: everything the CAB needs to decide, and nothing decided yet. */
export interface GovernanceAssessment {
    initiative: string;
    assessment: BuildAssessment;
    matrix: DecisionOutcome;
    riskLevel: RiskLevel;
    costUsd: number;
}

export interface GovernanceResult extends GovernanceAssessment {
    approval: ApprovalDecision | null;
    outcome: GovernanceOutcome;
}

export interface GovernorAgentDeps {
    cognitive: CognitiveClient;
    matrix: StrategicDecisionHelper;
    hitl: HitlManager;
    events: EventBus;
    logger: Logger;
    policy?: Partial<GovernorPolicy>;
}

/**
 * Agent 4: governance. Model-scored, code-decided, human-approved.
 *
 * In the target architecture the wait for approval is a suspended Temporal
 * workflow; here the `HitlManager` awaits the configured approval gateway, so
 * the agent code is identical in both worlds.
 */
export class GovernorAgent {
    private readonly policy: GovernorPolicy;

    constructor(private readonly deps: GovernorAgentDeps) {
        this.policy = {
            highRiskBuildCostUsd: deps.policy?.highRiskBuildCostUsd ?? 1_000_000,
            reviewMargin: deps.policy?.reviewMargin ?? 0.25
        };
    }

    /**
     * Model-scored, code-decided assessment without the human step: what the
     * orchestrator calls as the `agent4.assess` activity before its own CAB gate.
     */
    async assess(rawRequest: unknown): Promise<GovernanceAssessment> {
        const request = GovernanceRequestSchema.parse(rawRequest);
        const requirements = Sanitizer.maskPii(request.requirements);

        const assessment = await this.deps.cognitive.askLlm(
            `Initiative: ${request.initiative}\nRequirements:\n${requirements}\n\n` +
                `A SaaS alternative${request.saasVendor ? ` (${request.saasVendor})` : ''} was scored by procurement as ${JSON.stringify(request.buySaaS)}.\n` +
                'Score the custom-build option on the same four dimensions (1 = weak, 3 = strong), estimate its build cost in USD and explain briefly.',
            {
                schema: BuildAssessmentSchema,
                schemaName: 'BuildAssessment',
                instructions: 'You are an enterprise architect for a UAE bank under CBUAE data-residency obligations.'
            }
        );

        const matrix = this.deps.matrix.evaluateBuildVsBuy(assessment.data.customBuild, request.buySaaS);
        const riskLevel: RiskLevel = matrix.decision === 'BUY_SAAS' ? 'LOW' : this.classifyRisk(assessment.data, matrix);
        return { initiative: request.initiative, assessment: assessment.data, matrix, riskLevel, costUsd: assessment.costUsd };
    }

    /** Full governance run: assessment, then the human-in-the-loop decision through the configured gateway. */
    async run(rawRequest: unknown): Promise<GovernanceResult> {
        const { initiative, assessment, matrix, riskLevel, costUsd } = await this.assess(rawRequest);
        if (matrix.decision === 'BUY_SAAS') {
            await this.publish(initiative, matrix, null, 'BUY_SAAS');
            return { initiative, assessment, matrix, riskLevel, approval: null, outcome: 'BUY_SAAS', costUsd };
        }

        const approval = await this.deps.hitl.requestHumanApproval(
            `Matrix advises a custom build for "${initiative}" (build ${matrix.buildScore.toFixed(2)} vs SaaS ${matrix.buyScore.toFixed(2)}; est. $${assessment.estimatedBuildCostUsd.toLocaleString('en-US')}).`,
            riskLevel,
            { initiative, scores: assessment.customBuild, matrix: { build: matrix.buildScore, buy: matrix.buyScore } }
        );

        const outcome: GovernanceOutcome = approval.approved ? 'APPROVED_FOR_GITOPS' : 'REJECTED_BY_HUMAN';
        if (approval.approved) {
            this.deps.logger.info(`[Post-Process] Approval captured (${approval.evidence.type}${approval.evidence.verified ? ', verified' : ', unverified'}); GitOps deployment may proceed.`);
        } else {
            this.deps.logger.warn(`[Post-Process] Custom build rejected by ${approval.approver}; initiative returned to the backlog.`);
        }
        await this.publish(initiative, matrix, approval, outcome);
        return { initiative, assessment, matrix, riskLevel, approval, outcome, costUsd };
    }

    private classifyRisk(assessment: BuildAssessment, matrix: DecisionOutcome): RiskLevel {
        if (assessment.estimatedBuildCostUsd >= this.policy.highRiskBuildCostUsd * 5) return 'CRITICAL';
        if (assessment.estimatedBuildCostUsd >= this.policy.highRiskBuildCostUsd) return 'HIGH';
        if (matrix.margin < this.policy.reviewMargin) return 'HIGH';
        return 'MEDIUM';
    }

    private async publish(initiative: string, matrix: DecisionOutcome, approval: ApprovalDecision | null, outcome: GovernanceOutcome): Promise<void> {
        await this.deps.events.publish(Topics.WORKFLOW_EVENTS, 'governance.decision', { initiative, decision: matrix.decision, outcome, approval }, { key: initiative });
    }
}
