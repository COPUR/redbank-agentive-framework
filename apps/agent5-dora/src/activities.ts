import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry } from '@redbank/shared-core';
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
