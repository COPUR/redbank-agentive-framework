import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry, metrics, Topics } from '@redbank/shared-core';
import { DoraAgent } from './agent';
import { DebtCalculator } from './debt_calculator';
import { SimulatedIssueTracker, type IssueTracker } from './issue_tracker';
import { JiraRestIssueTracker } from './jira_rest_issue_tracker';

/** Jira REST in live mode when configured; otherwise the simulated tracker (with a warning in live mode). */
export function selectIssueTracker(runtime: Runtime): IssueTracker {
    const { jira } = runtime.config.integrations;
    if (runtime.config.mode === 'live' && jira) return new JiraRestIssueTracker({ ...jira, fetchImpl: runtime.fetchImpl, logger: runtime.logger });
    if (runtime.config.mode === 'live') runtime.logger.warn('[Agent 5] Live mode without JIRA_* configuration: refactoring epics go to the simulated tracker.');
    return new SimulatedIssueTracker();
}

/**
 * Activities Agent 5 offers to the orchestrator (`AGENT_MODE=serve`).
 *
 *   agent5.assessTechDebt   CMDB record/event → Tech Radar ring, Technical Debt Index, refactoring epic
 */
export function createActivities(runtime: Runtime): ActivityHandlers {
    const agent = new DoraAgent({ cognitive: runtime.cognitive, debt: new DebtCalculator(runtime.logger), issues: selectIssueTracker(runtime), events: runtime.events, logger: runtime.logger });
    return new ActivityRegistry('agent5').add('assessTechDebt', async (ctx) => agent.handle(ctx.input)).toHandlers();
}

const cdcEvents = metrics.counter('cmdb_cdc_events_total', 'CMDB change events consumed by Agent 5 in serve mode', ['outcome']);

/**
 * Serve-mode subscription: every CMDB change event on `redbank.cmdb.cdc` (Kafka REST
 * bus in live mode, in-memory otherwise) is assessed as it arrives. A failing
 * assessment is dead-lettered by the bus with the original event and the error.
 * Returns the function that stops the subscription.
 */
export async function subscribeToCdc(runtime: Runtime): Promise<() => Promise<void>> {
    const agent = new DoraAgent({ cognitive: runtime.cognitive, debt: new DebtCalculator(runtime.logger), issues: selectIssueTracker(runtime), events: runtime.events, logger: runtime.logger });
    const unsubscribe = await runtime.events.subscribe(
        Topics.CMDB_CDC,
        async (event) => {
            try {
                const result = await agent.handle(event.payload);
                cdcEvents.inc({ outcome: result.epicKey ? 'epic-raised' : 'assessed' });
            } catch (error) {
                cdcEvents.inc({ outcome: 'failed' });
                throw error;
            }
        },
        { groupId: 'agent5-dora' }
    );
    runtime.logger.info(`[Agent 5] Subscribed to ${Topics.CMDB_CDC} on ${runtime.events.name}; assessing every CMDB change as it arrives.`);
    return async () => {
        unsubscribe();
    };
}