import { resolve } from 'node:path';
import { bootstrapAgent, ConfigError, DOMAIN_IDS, domainProfile, isDomainId, type DomainId } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { createDomainActivities } from './activities';
import { DomainDeveloperAgent } from './agent';
import { demoRequest, mockRules } from './fixtures';

/**
 * Domain agent entry point. `REDBANK_DOMAIN` selects the domain this process
 * serves (one worker per domain in the fleet).
 *
 *   AGENT_MODE=demo   designs and scaffolds the demo service of REDBANK_DOMAIN (or of
 *                     every domain when unset) into GENERATED_DIR (default .generated)
 *   AGENT_MODE=serve  exposes <domain>.designService / generateService / developService
 */
const requested = process.env.REDBANK_DOMAIN ?? process.env.DOMAIN;
if (requested !== undefined && !isDomainId(requested)) {
    throw new ConfigError(`REDBANK_DOMAIN must be one of ${DOMAIN_IDS.join(', ')} (got '${requested}')`);
}
const outputDir = resolve(process.env.GENERATED_DIR ?? '.generated');
const serveDomain: DomainId | undefined = requested;
if (process.env.AGENT_MODE === 'serve' && !serveDomain) {
    throw new ConfigError(`REDBANK_DOMAIN is required in serve mode (one of ${DOMAIN_IDS.join(', ')})`);
}

bootstrapAgent(
    {
        agentId: `domain-${serveDomain ?? 'fleet'}`,
        mockRules,
        redactor: Sanitizer.maskPii,
        activities: serveDomain ? (runtime) => createDomainActivities(runtime, serveDomain, { outputDir: process.env.GENERATED_DIR ? outputDir : undefined }) : undefined,
        describe: () => ({ domain: serveDomain ?? 'fleet', generatedDir: process.env.GENERATED_DIR ? outputDir : 'not written' })
    },
    async (runtime) => {
        const domains: DomainId[] = serveDomain ? [serveDomain] : [...DOMAIN_IDS];
        const notes: string[] = [];
        for (const domain of domains) {
            const agent = new DomainDeveloperAgent({ profile: domainProfile(domain), cognitive: runtime.cognitive, events: runtime.events, logger: runtime.logger, language: runtime.language, vocabulary: runtime.vocabulary, outputDir });
            const result = await agent.develop(demoRequest(domain));
            notes.push(`${domain}: ${result.manifest.serviceName} (${result.blueprint.riskLevel}, ${result.blueprint.adjustments.length} adjustment(s), ${result.learned.added} term(s) learned, ${result.grounding?.grounded === false ? `${result.grounding.issues.length} ungrounded term(s)` : 'grounded'}, ${result.files.length} files → ${result.writtenTo})`);
        }
        return { outcome: 'SUCCESS', notes };
    }
);
