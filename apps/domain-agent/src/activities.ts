import type { ActivityHandlers, DomainId, Runtime } from '@redbank/shared-core';
import { ActivityRegistry, domainProfile } from '@redbank/shared-core';
import { DomainDeveloperAgent, ungroundedTerms } from './agent';

export interface DomainActivityOptions {
    /** Directory scaffolds are written to (`GENERATED_DIR`); omitted = returned only. */
    outputDir?: string;
}

/**
 * Activities a domain agent offers to the orchestrator (`AGENT_MODE=serve`),
 * namespaced by the domain id:
 *
 *   <domain>.designService     request → policy-checked blueprint (learning skill, analysis skill, model, policy);
 *                              the output carries the grounding report so the workflow can ask a human about
 *                              terms the design uses that neither the requirement nor the language knows
 *   <domain>.generateService   blueprint (+ terms a human accepted) → scaffold files + manifest (deterministic);
 *                              the approved design's names enter the domain language
 *   <domain>.developService    both in one step (no human review in between)
 */
export function createDomainActivities(runtime: Runtime, domain: DomainId, options: DomainActivityOptions = {}): ActivityHandlers {
    const agent = new DomainDeveloperAgent({
        profile: domainProfile(domain),
        cognitive: runtime.cognitive,
        events: runtime.events,
        logger: runtime.logger,
        language: runtime.language,
        vocabulary: runtime.vocabulary,
        outputDir: options.outputDir
    });
    return new ActivityRegistry(domain)
        .add('designService', async (ctx) => {
            const result = await agent.design(ctx.input);
            return {
                blueprint: result.blueprint,
                analysis: result.analysis,
                grounding: result.grounding,
                ungroundedTerms: ungroundedTerms(result.grounding),
                learned: result.learned,
                costUsd: result.costUsd,
                cached: result.cached,
                attempts: result.attempts
            };
        })
        .add('generateService', async (ctx) => {
            const { blueprint, acceptedTerms, acceptedBy } = (ctx.input ?? {}) as { blueprint?: unknown; acceptedTerms?: string[]; acceptedBy?: string };
            return agent.generate(blueprint ?? ctx.input, { acceptedTerms, acceptedBy });
        })
        .add('developService', async (ctx) => {
            const result = await agent.develop(ctx.input);
            return { blueprint: result.blueprint, manifest: result.manifest, files: result.files, writtenTo: result.writtenTo, grounding: result.grounding, costUsd: result.costUsd, cached: result.cached };
        })
        .toHandlers();
}
