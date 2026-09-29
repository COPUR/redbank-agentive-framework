import { bootstrapAgent } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createActivities } from './activities';
import { TopographerAgent } from './agent';
import { demoInput, mockRules } from './fixtures';
import { SchemaGenerator } from './schema_generator';

/** Agent 2 entry point: `AGENT_MODE=demo` splits the demo estate; `AGENT_MODE=serve` exposes `agent2.proposeTopology`. */
bootstrapAgent({ agentId: 'agent2-topographer', mockRules, redactor: Sanitizer.maskPii, activities: createActivities }, async (runtime) => {
    const agent = new TopographerAgent({
        cognitive: runtime.cognitive,
        schemas: new SchemaGenerator(runtime.logger),
        events: runtime.events,
        logger: runtime.logger
    });

    const result = await agent.run(demoInput);
    for (const [context, sql] of Object.entries(result.ddl)) {
        runtime.logger.info(`DDL for ${context}:\n${sql}`);
    }
    return { outcome: 'SUCCESS', notes: [`${result.split.boundedContexts.length} bounded contexts`] };
});
