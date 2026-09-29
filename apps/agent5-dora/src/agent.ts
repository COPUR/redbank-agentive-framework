import type { CognitiveClient, EventBus, Logger } from '@redbank/shared-core';
import { Topics } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { DebtCalculator, type DebtAssessment } from './debt_calculator';
import type { IssueTracker } from './issue_tracker';
import { CmdbCdcEventSchema, TechRadarAssessmentSchema, type TechRadarAssessment } from './schemas';

export interface DoraAuditResult {
    component: string;
    assessment: TechRadarAssessment;
    debt: DebtAssessment;
    epicKey: string | null;
    costUsd: number;
}

export interface DoraAgentDeps {
    cognitive: CognitiveClient;
    debt: DebtCalculator;
    issues: IssueTracker;
    events: EventBus;
    logger: Logger;
    /** Jira project for refactoring epics. */
    epicProject?: string;
}

/**
 * Agent 5: DORA auditor (DevOps Research & Assessment style delivery health
 * plus technical-debt control). Consumes CMDB CDC events, has the model
 * describe the component, then scores it deterministically and raises an
 * epic when the Tech Radar says HOLD.
 */
export class DoraAgent {
    constructor(private readonly deps: DoraAgentDeps) {}

    async handle(rawEvent: unknown): Promise<DoraAuditResult> {
        const event = CmdbCdcEventSchema.parse(rawEvent);
        const description = Sanitizer.maskPii(event.description);

        const assessment = await this.deps.cognitive.askLlm(
            `CMDB change event (${event.changeType}) for component "${event.component}".\n` +
                `Attributes: ${JSON.stringify(Sanitizer.maskObject(event.attributes))}\nNotes: ${description}\n\n` +
                'Assess the component: Tech Radar ring, complexity (0-100), whether it is a monolith, whether it couples directly to a shared database, ' +
                'and whether this change bypassed the CI/CD pipeline.',
            { schema: TechRadarAssessmentSchema, schemaName: 'TechRadarAssessment', instructions: 'You audit enterprise architecture against DORA delivery metrics and a Strangler Fig modernisation strategy.' }
        );

        const debt = this.deps.debt.analyzeArchitectureDebt(event.component, {
            isMonolith: assessment.data.isMonolith,
            hasDirectDbCoupling: assessment.data.hasDirectDbCoupling,
            bypassedCiCd: assessment.data.bypassedCiCd || event.changeType === 'DEPLOYED_OUT_OF_BAND'
        });

        let epicKey: string | null = null;
        if (debt.raiseEpic) {
            const epic = await this.deps.issues.createEpic({
                project: this.deps.epicProject ?? 'TECH-DEBT',
                summary: `Refactor ${event.component} (TDI ${debt.tdi.toFixed(1)}, radar ${debt.techRadar})`,
                description: `${assessment.data.rationale ?? ''}\nStrangler Fig decoupling tasks required. Signals: monolith=${assessment.data.isMonolith}, directDbCoupling=${assessment.data.hasDirectDbCoupling}.`.trim(),
                labels: ['TECH-DEBT-REFACTOR', 'strangler-fig', `radar-${debt.techRadar.toLowerCase()}`]
            });
            epicKey = epic.key;
            this.deps.logger.warn(`[Post-Process] Epic ${epic.key} raised in ${this.deps.issues.name}.`);
        } else {
            this.deps.logger.info(`[Post-Process] ${event.component}: TDI ${debt.tdi.toFixed(1)}, radar ${debt.techRadar}; no action required.`);
        }

        await this.deps.events.publish(Topics.AGENT_AUDIT, 'techradar.assessed', { component: event.component, tdi: debt.tdi, techRadar: debt.techRadar, epicKey }, { key: event.component });

        return { component: event.component, assessment: assessment.data, debt, epicKey, costUsd: assessment.costUsd };
    }
}
