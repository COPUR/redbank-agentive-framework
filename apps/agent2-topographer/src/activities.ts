import type { ActivityHandlers, Runtime } from '@redbank/shared-core';
import { ActivityRegistry, inferDomainId } from '@redbank/shared-core';
import { TopographerAgent, type TopographyInput } from './agent';
import { SchemaGenerator } from './schema_generator';
import { TopographyInputSchema } from './schemas';

/**
 * Activities Agent 2 offers to the orchestrator (`AGENT_MODE=serve`).
 *
 *   agent2.proposeTopology   CMDB export (+ attached architecture diagrams) → bounded contexts (CDE isolated)
 *                            + DDL per context + Mermaid context map
 */
export function createActivities(runtime: Runtime): ActivityHandlers {
    const agent = new TopographerAgent({ cognitive: runtime.cognitive, schemas: new SchemaGenerator(runtime.logger), events: runtime.events, logger: runtime.logger });
    return new ActivityRegistry('agent2')
        .add('proposeTopology', async (ctx) => {
            const input: TopographyInput = TopographyInputSchema.parse(ctx.input);
            const result = await agent.run(input);
            // The model may leave the owning domain blank; the catalogue's keyword mapping fills the gap deterministically.
            const boundedContexts = result.split.boundedContexts.map((context) => ({ ...context, domain: context.domain ?? inferDomainId(context.name) }));
            return {
                estate: input.estateName,
                boundedContexts,
                ddl: result.ddl,
                contextMap: result.contextMap,
                estimatedMonthlyCostUsd: result.split.estimatedMonthlyCostUsd,
                rationale: result.split.rationale,
                extraction: result.extraction,
                diagrams: result.diagrams,
                costUsd: result.costUsd,
                tiersUsed: result.tiersUsed
            };
        })
        .toHandlers();
}
