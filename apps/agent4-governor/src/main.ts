import { bootstrapAgent } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createActivities } from './activities';
import { GovernorAgent } from './agent';
import { StrategicDecisionHelper } from './decision_matrix';
import { demoRequest, mockRules } from './fixtures';

/** Agent 4 entry point: `AGENT_MODE=demo` governs the demo initiative; `AGENT_MODE=serve` exposes `agent4.assess` / `agent4.govern`. */
bootstrapAgent({ agentId: 'agent4-governor', mockRules, redactor: Sanitizer.maskPii, activities: createActivities }, async (runtime) => {
    const agent = new GovernorAgent({
        cognitive: runtime.cognitive,
        matrix: new StrategicDecisionHelper(runtime.logger),
        hitl: runtime.hitl,
        events: runtime.events,
        logger: runtime.logger
    });

    const result = await agent.run(demoRequest);
    return {
        outcome: result.outcome === 'REJECTED_BY_HUMAN' ? 'HALTED' : 'SUCCESS',
        notes: [`${result.matrix.decision} (${result.matrix.buildScore.toFixed(2)} vs ${result.matrix.buyScore.toFixed(2)}) → ${result.outcome}`]
    };
});
