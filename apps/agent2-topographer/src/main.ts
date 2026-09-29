import { bootstrapAgent } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createActivities } from './activities';
import { TopographerAgent } from './agent';
import { demoDiagram, demoInput, mockRules } from './fixtures';
import { SchemaGenerator } from './schema_generator';

/**
 * Agent 2 entry point: `AGENT_MODE=demo` splits the demo estate (reading the attached diagram on the
 * vision tier first); `AGENT_MODE=serve` exposes `agent2.proposeTopology`.
 */
bootstrapAgent({ agentId: 'agent2-topographer', mockRules, redactor: Sanitizer.maskPii, activities: createActivities }, async (runtime) => {
    const agent = new TopographerAgent({
        cognitive: runtime.cognitive,
        schemas: new SchemaGenerator(runtime.logger),
        events: runtime.events,
        logger: runtime.logger
    });

    const result = await agent.run({ ...demoInput, diagrams: [demoDiagram] });
    for (const [context, sql] of Object.entries(result.ddl)) {
        runtime.logger.info(`DDL for ${context}:\n${sql}`);
    }
    runtime.logger.info(`Context map (Mermaid):\n${result.contextMap}`);
    return { outcome: 'SUCCESS', notes: [`${result.split.boundedContexts.length} bounded contexts`, `tiers used: ${result.tiersUsed.join(', ')}`, `${result.diagrams?.length ?? 0} diagram(s) read`] };
});
