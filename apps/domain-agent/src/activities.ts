import type { ActivityHandlers, DomainId, Runtime } from '@redbank/shared-core';
import { ActivityRegistry, domainProfile } from '@redbank/shared-core';
import { DomainDeveloperAgent } from './agent';

export interface DomainActivityOptions {
    /** Directory scaffolds are written to (`GENERATED_DIR`); omitted = returned only. */
    outputDir?: string;
}

/**
 * Activities a domain agent offers to the orchestrator (`AGENT_MODE=serve`),
 * namespaced by the domain id:
 *
 *   <domain>.designService     request → policy-checked blueprint (model + policy)
 *   <domain>.generateService   blueprint → scaffold files + manifest (deterministic)
 *   <domain>.developService    both in one step
 */
export function createDomainActivities(runtime: Runtime, domain: DomainId, options: DomainActivityOptions = {}): ActivityHandlers {
    const agent = new DomainDeveloperAgent({ profile: domainProfile(domain), cognitive: runtime.cognitive, events: runtime.events, logger: runtime.logger, outputDir: options.outputDir });
    return new ActivityRegistry(domain)
        .add('designService', async (ctx) => {
            const result = await agent.design(ctx.input);
            return { blueprint: result.blueprint, costUsd: result.costUsd, cached: result.cached, attempts: result.attempts };
        })
        .add('generateService', async (ctx) => {
            const { blueprint } = (ctx.input ?? {}) as { blueprint?: unknown };
            return agent.generate(blueprint ?? ctx.input);
        })
        .add('developService', async (ctx) => {
            const result = await agent.develop(ctx.input);
            return { blueprint: result.blueprint, manifest: result.manifest, files: result.files, writtenTo: result.writtenTo, costUsd: result.costUsd, cached: result.cached };
        })
        .toHandlers();
}
