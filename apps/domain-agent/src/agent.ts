import { join } from 'node:path';
import type { CognitiveClient, DomainProfile, EventBus, Logger } from '@redbank/shared-core';
import { Topics, writeFileMap } from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { ScaffoldGenerator } from './generator';
import { applyDomainPolicy } from './policy';
import { ServiceBlueprintSchema, ServiceDesignSchema, ServiceRequestSchema, type GeneratedFile, type ScaffoldManifest, type ServiceBlueprint, type ServiceRequest } from './schemas';

export interface DesignResult {
    request: ServiceRequest;
    blueprint: ServiceBlueprint;
    costUsd: number;
    cached: boolean;
    attempts: number;
}

export interface DevelopResult extends DesignResult {
    manifest: ScaffoldManifest;
    files: GeneratedFile[];
    /** Directory the scaffold was written to, when `outputDir` is configured. */
    writtenTo?: string;
}

export interface DomainDeveloperDeps {
    profile: DomainProfile;
    cognitive: CognitiveClient;
    events: EventBus;
    logger: Logger;
    generator?: ScaffoldGenerator;
    /** When set, `develop()` writes each scaffold to `<outputDir>/<serviceName>/`. */
    outputDir?: string;
    now?: () => Date;
}

/**
 * Domain developer agent: one per business domain.
 *
 *   top bread    validate the request (Zod), mask PII, frame the domain policy for the model
 *   meat         the model proposes a service design against the `ServiceDesign` contract
 *   bottom bread the domain policy repairs and classifies the design; the generator turns the
 *                blueprint into a reviewable microservice scaffold; audit events are published
 */
export class DomainDeveloperAgent {
    private readonly generator: ScaffoldGenerator;

    constructor(private readonly deps: DomainDeveloperDeps) {
        this.generator = deps.generator ?? new ScaffoldGenerator({ now: deps.now });
    }

    get profile(): DomainProfile {
        return this.deps.profile;
    }

    async design(rawRequest: unknown): Promise<DesignResult> {
        const request = ServiceRequestSchema.parse(rawRequest);
        const profile = this.deps.profile;
        if (request.domain !== profile.id) {
            throw new Error(`This is the ${profile.id} domain agent; it does not design ${request.domain} services`);
        }
        const requirements = Sanitizer.redact(request.requirements);
        if (requirements.redacted) {
            this.deps.logger.warn(`[Pre-Process] PII removed from the requirements of ${request.boundedContext.name} before inference`, {
                findings: requirements.findings.map((finding) => `${finding.type}x${finding.count}`).join(',')
            });
        }
        const existingSchema = request.existingSchema ? Sanitizer.maskPii(request.existingSchema).slice(0, 12_000) : undefined;

        const prompt =
            `Domain: ${profile.name} (${profile.id})\n` +
            `BIAN service domains: ${profile.bianServiceDomains.join(', ')}\n` +
            `Bounded context: "${request.boundedContext.name}"` +
            (request.boundedContext.databases.length > 0 ? ` migrating from ${request.boundedContext.databases.join(', ')}` : '') +
            (request.boundedContext.isCde ? ' (cardholder-data environment)' : '') +
            (request.boundedContext.migrationPattern ? ` using ${request.boundedContext.migrationPattern}` : '') +
            `\n` +
            (request.estate ? `Estate: ${request.estate}\n` : '') +
            `Regulatory constraints: ${profile.regulations.join('; ')}\n` +
            `PCI-DSS scope: ${profile.pciScope}. Data classification ceiling: ${profile.dataClassification}. Data residency: UAE.\n` +
            `Requirements (PII already masked):\n${requirements.text}\n` +
            (existingSchema ? `\nExisting schema to migrate from:\n${existingSchema}\n` : '') +
            `\nDesign ONE microservice for this bounded context: a kebab-case service name, the BIAN service domain it implements, ` +
            `its aggregates with typed fields classified PUBLIC | INTERNAL | CONFIDENTIAL | RESTRICTED (RESTRICTED for card numbers, identity documents, ` +
            `dates of birth, credentials and tokens), the commands it accepts and the events they emit, the queries it answers, its dependencies on other services, ` +
            `and whether its API is exposed outside the service mesh.`;

        const proposal = await this.deps.cognitive.askLlm(prompt, {
            schema: ServiceDesignSchema,
            schemaName: 'ServiceDesign',
            instructions:
                `You are a senior domain engineer at a UAE bank building BIAN-aligned microservices under PCI-DSS v4 and CBUAE regulations. ` +
                `Design for database-per-service, event-driven integration and auditable commands. Never store sensitive authentication data.`,
            // Two designs that differ in one requirement are different services: reuse identical prompts only.
            cache: 'exact'
        });
        this.deps.logger.info(
            `[Design] ${profile.name}: model proposed '${proposal.data.serviceName}' (${proposal.data.aggregates.length} aggregate(s), ${proposal.data.commands.length} command(s), ${proposal.data.events.length} event(s))`
        );

        const blueprint = applyDomainPolicy(proposal.data, profile, request, this.deps.now);
        const blocking = blueprint.adjustments.filter((adjustment) => adjustment.severity === 'blocking');
        if (blocking.length > 0) {
            this.deps.logger.warn(`[Policy] ${blocking.length} blocking finding(s) repaired in '${blueprint.design.serviceName}': ${blocking.map((adjustment) => adjustment.rule).join(', ')}`);
        }
        this.deps.logger.info(`[Policy] '${blueprint.design.serviceName}' is ${blueprint.riskLevel} risk (${blueprint.adjustments.length} adjustment(s), fingerprint ${blueprint.fingerprint})`);
        await this.deps.events.publish(
            Topics.AGENT_AUDIT,
            'service.designed',
            { domain: profile.id, service: blueprint.design.serviceName, boundedContext: request.boundedContext.name, riskLevel: blueprint.riskLevel, adjustments: blueprint.adjustments, fingerprint: blueprint.fingerprint },
            { key: blueprint.design.serviceName }
        );
        return { request, blueprint, costUsd: proposal.costUsd, cached: proposal.cached, attempts: proposal.attempts };
    }

    generate(rawBlueprint: unknown): { files: GeneratedFile[]; manifest: ScaffoldManifest } {
        const blueprint = ServiceBlueprintSchema.parse(rawBlueprint);
        if (blueprint.domain !== this.deps.profile.id) {
            throw new Error(`This is the ${this.deps.profile.id} domain agent; it does not generate ${blueprint.domain} services`);
        }
        const result = this.generator.generate(blueprint, this.deps.profile);
        this.deps.logger.info(`[Generate] '${blueprint.design.serviceName}': ${result.files.length} file(s), ${result.manifest.files.reduce((total, file) => total + file.bytes, 0)} bytes`);
        return result;
    }

    async develop(rawRequest: unknown): Promise<DevelopResult> {
        const designed = await this.design(rawRequest);
        const { files, manifest } = this.generate(designed.blueprint);
        let writtenTo: string | undefined;
        if (this.deps.outputDir) {
            writtenTo = await writeScaffold(this.deps.outputDir, manifest.serviceName, files);
            this.deps.logger.info(`[Generate] Scaffold written to ${writtenTo}`);
        }
        await this.deps.events.publish(Topics.AGENT_AUDIT, 'service.scaffolded', { domain: this.deps.profile.id, service: manifest.serviceName, files: manifest.files.length, fingerprint: manifest.fingerprint }, { key: manifest.serviceName });
        return { ...designed, manifest, files, writtenTo };
    }
}

/** Writes a scaffold under `<outputDir>/<serviceName>/`; refuses paths that escape it. */
export async function writeScaffold(outputDir: string, serviceName: string, files: GeneratedFile[]): Promise<string> {
    if (!/^[a-z][a-z0-9-]*$/.test(serviceName)) throw new Error(`Unsafe service name '${serviceName}'`);
    return writeFileMap(join(outputDir, serviceName), files);
}
