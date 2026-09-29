import type { CognitiveClient, EventBus, Logger, RegulatoryCorpus, RetrievedRule, RiskLevel } from '@redbank/shared-core';
import { citationGrounding, citationOf, riskRank, Topics } from '@redbank/shared-core';
import { Sanitizer, type KillSwitch, type KillSwitchReport } from '@redbank/security-lib';
import { ComplianceVerdictSchema, LldSubmissionSchema, type ComplianceVerdict } from './schemas';
import { TraGenerator, type TraReport } from './tra_generator';

export interface ScoperPolicy {
    /** Trigger the kill switch when the verdict severity is at least this level and an origin agent is known. Default CRITICAL. */
    killSwitchFrom: RiskLevel;
    /** Regulatory rules retrieved into the prompt per design. Default 6. */
    retrievedRules: number;
}

export interface ScoperResult {
    lldId: string;
    verdict: ComplianceVerdict;
    tra: TraReport | null;
    /** True when the GitOps pipeline must not proceed. */
    haltPipeline: boolean;
    incident: KillSwitchReport | null;
    /** Rules the verdict was grounded on (retrieved from the corpus for this design). */
    retrievedRules: RetrievedRule[];
    costUsd: number;
}

export interface ScoperAgentDeps {
    cognitive: CognitiveClient;
    tra: TraGenerator;
    killSwitch: KillSwitch;
    events: EventBus;
    logger: Logger;
    /** Regulatory corpus for retrieval-augmented verdicts and citation grounding; without it the model works from its own knowledge. */
    corpus?: RegulatoryCorpus;
    policy?: Partial<ScoperPolicy>;
}

/**
 * Agent 3: regulatory enforcer.
 *
 * Deterministic rules run first and cannot be argued away by a model; the LLM
 * adds judgement for what rules cannot see, grounded on the regulatory rules
 * retrieved for this design (it may only cite rules that exist). Any violation
 * halts the pipeline and yields a Targeted Risk Analysis that references the
 * rules; a CRITICAL violation attributed to a known agent triggers autonomous
 * containment through the kill switch.
 */
export class ScoperAgent {
    private readonly policy: ScoperPolicy;

    constructor(private readonly deps: ScoperAgentDeps) {
        this.policy = { killSwitchFrom: deps.policy?.killSwitchFrom ?? 'CRITICAL', retrievedRules: deps.policy?.retrievedRules ?? 6 };
    }

    async run(rawSubmission: unknown): Promise<ScoperResult> {
        const submission = LldSubmissionSchema.parse(rawSubmission);
        const sanitised = Sanitizer.maskPii(submission.content);
        const deterministic = this.deps.tra.detectDeterministicViolations(submission);
        if (deterministic.length > 0) {
            this.deps.logger.warn(`[Pre-Process] Deterministic rule hit(s) on ${submission.lldId}: ${deterministic.join(', ')}`);
        }

        // Retrieval: the rules that apply to this design, plus the ones behind the deterministic findings.
        const rules = this.deps.corpus
            ? await this.deps.corpus.search(`${submission.service}: ${sanitised}\nFacts: ${JSON.stringify(submission.facts)}`, { limit: this.policy.retrievedRules, violationCodes: deterministic })
            : [];
        const regulations =
            rules.length > 0
                ? `Applicable regulations (cite them as "<framework> <rule>", e.g. "${citationOf(rules[0])}"; cite nothing else):\n` +
                  rules.map((rule) => `- ${citationOf(rule)} — ${rule.title}: ${rule.body}${rule.violationCode ? ` [violation code ${rule.violationCode}]` : ''}`).join('\n') +
                  '\n\n'
                : '';
        const corpus = this.deps.corpus;

        const verdict = await this.deps.cognitive.askLlm(
            `Low-level design ${submission.lldId} for service "${submission.service}":\n${sanitised}\n\n` +
                `Known facts: ${JSON.stringify(submission.facts)}.\n` +
                regulations +
                'Assess compliance with PCI-DSS v4, the CBUAE Open Finance API security standard and UAE data residency. ' +
                'List every violation code that applies, cite the applicable regulations that support each one, and rate the overall severity.',
            {
                schema: ComplianceVerdictSchema,
                schemaName: 'ComplianceVerdict',
                instructions: 'You are a payments compliance officer. Be strict: an unproven control is a missing control. Cite only the regulations you were given.',
                // A verdict is a control decision: reuse it for the identical design only, never for a similar one.
                cache: 'exact',
                priority: 'interactive',
                grounding: corpus
                    ? {
                          checks: [
                              citationGrounding<ComplianceVerdict>({
                                  select: (data) => data.citations.map((value, index) => ({ path: `citations.${index}`, value })),
                                  resolve: async (value) => (await corpus.resolve(value)) !== undefined,
                                  describe: 'the regulatory corpus'
                              })
                          ]
                      }
                    : undefined
            }
        );
        if (verdict.grounding && verdict.grounding.rejectedAttempts > 0) {
            this.deps.logger.warn(`[Grounding] ${submission.lldId}: the model cited ${verdict.grounding.rejectedAttempts} time(s) rules that do not exist before producing a grounded verdict`);
        }

        const tra = this.deps.tra.generate(submission, verdict.data, deterministic, rules);
        const haltPipeline = tra !== null;
        let incident: KillSwitchReport | null = null;

        if (haltPipeline) {
            this.deps.logger.error(`[Post-Process] Compliance violation in ${submission.lldId}: ${tra.codes.join(', ')} (severity ${tra.severity}); references ${tra.references.map((reference) => reference.citation).join(', ') || 'none'}.`);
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

        return { lldId: submission.lldId, verdict: verdict.data, tra, haltPipeline, incident, retrievedRules: rules, costUsd: verdict.costUsd };
    }
}
