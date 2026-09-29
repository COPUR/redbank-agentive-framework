import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry } from '@redbank/shared-core';
import { GovernorAgent } from './agent';
import { StrategicDecisionHelper } from './decision_matrix';

/**
 * Activities Agent 4 offers to the orchestrator (`AGENT_MODE=serve`).
 *
 *   agent4.assess   initiative + vendor scores → Build-vs-Buy matrix + risk level (no human step:
 *                   the orchestrator owns the CAB gate as a durable, suspending workflow step)
 *   agent4.govern   the full run including the in-process human-in-the-loop decision
 */
export function createActivities(runtime: Runtime): ActivityHandlers {
    const agent = new GovernorAgent({ cognitive: runtime.cognitive, matrix: new StrategicDecisionHelper(runtime.logger), hitl: runtime.hitl, events: runtime.events, logger: runtime.logger });
    return new ActivityRegistry('agent4')
        .add('assess', async (ctx) => agent.assess(ctx.input))
        .add('govern', async (ctx) => agent.run(ctx.input))
        .toHandlers();
}
