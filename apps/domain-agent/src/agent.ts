import { join } from 'node:path';
import type { BoundaryAnalysis, CognitiveClient, DomainProfile, EmbeddingProvider, EventBus, GlossaryExtraction, GlossaryTerm, GroundingReport, LearnReport, Logger, Skill, TermReference, UbiquitousLanguage } from '@redbank/shared-core';
import {
    BoundaryAnalysisSchema,
    buildDomainPrefill,
    catalogueGlossary,
    DOMAIN_IDS,
    domainProfile,
    GlossaryExtractionSchema,
    HashingEmbeddingProvider,
    InMemoryUbiquitousLanguage,
    InMemoryVocabularyIndex,
    renderBoundaryAnalysis,
    renderSkills,
    semanticVocabularyGrounding,
    skillById,
    skillsFor,
    Topics,
    vocabularyFromText,
    vocabularyGrounding,
    VocabularyMatcher,
    vocabularyOf,
    writeFileMap
} from '@redbank/shared-core';
import { Sanitizer } from '@redbank/security-lib';
import { ScaffoldGenerator } from './generator';
import { applyDomainPolicy } from './policy';
import { ServiceBlueprintSchema, ServiceDesignSchema, ServiceRequestSchema, type GeneratedFile, type ScaffoldManifest, type ServiceBlueprint, type ServiceDesign, type ServiceRequest } from './schemas';

export interface DesignResult {
    request: ServiceRequest;
    blueprint: ServiceBlueprint;
    /** Terms the learning skill added to the domain language before designing. */
    learned: LearnReport;
    /** Boundary analysis the design was framed with. */
    analysis?: BoundaryAnalysis;
    /** Hallucination check of the design: ungrounded terms need a human before the scaffold is generated. */
    grounding?: GroundingReport;
    /** Glossary terms the vocabulary index matched to the request and handed to the model. */
    matchedTerms: string[];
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

export interface GenerateOptions {
    /** Ungrounded terms a human accepted: they enter the domain language (source `human`) before generation. */
    acceptedTerms?: string[];
    /** Who accepted them (recorded in the definition). */
    acceptedBy?: string;
}

export interface DomainDeveloperDeps {
    profile: DomainProfile;
    cognitive: CognitiveClient;
    events: EventBus;
    logger: Logger;
    /** The domain's glossary; defaults to the in-memory catalogue vocabulary. */
    language?: UbiquitousLanguage;
    /** The glossary embedded (prompt matching, nearest canonical term); defaults to an in-memory index over `embeddings`. */
    vocabulary?: VocabularyMatcher;
    /** Embedding model for the default vocabulary index (hashing when unset). */
    embeddings?: EmbeddingProvider;
    /** Skills applied to this domain; defaults to the catalogue's. */
    skills?: Skill[];
    /** Run the learning skill on every request (default true). */
    learn?: boolean;
    /** Run the boundary analysis skill before designing (default true). */
    analyze?: boolean;
    generator?: ScaffoldGenerator;
    /** When set, `develop()` writes each scaffold to `<outputDir>/<serviceName>/`. */
    outputDir?: string;
    now?: () => Date;
}

/**
 * Domain developer agent: one per business domain.
 *
 *   learn        a learning skill extracts the ubiquitous language of the request (terms grounded in the input)
 *   analyse      an analysis skill maps the bounded context: what it owns, upstream/downstream, invariants
 *   top bread    validate the request (Zod), mask PII, prefill the prompt with the domain language and skills,
 *                match the request against the vocabulary index and hand the model the terms it is about
 *   meat         the model proposes a service design against the `ServiceDesign` contract (local tiers first)
 *   grounding    every identifier of the design must come from the request or the language; a near miss is
 *                corrected with its nearest canonical term, what persists is handed to a human (never silently
 *                accepted)
 *   bottom bread the domain policy repairs and classifies the design; the generator turns the blueprint into
 *                a reviewable scaffold; approved designs feed the language back (aggregates, commands, events)
 */
export class DomainDeveloperAgent {
    private readonly generator: ScaffoldGenerator;
    private readonly language: UbiquitousLanguage;
    private readonly vocabulary: VocabularyMatcher;
    private readonly skills: Skill[];

    constructor(private readonly deps: DomainDeveloperDeps) {
        this.generator = deps.generator ?? new ScaffoldGenerator({ now: deps.now });
        this.language = deps.language ?? new InMemoryUbiquitousLanguage(catalogueGlossary(deps.profile.id));
        this.vocabulary = deps.vocabulary ?? new VocabularyMatcher({ language: this.language, index: new InMemoryVocabularyIndex(deps.embeddings ?? new HashingEmbeddingProvider()), logger: deps.logger });
        this.skills = deps.skills ?? skillsFor(deps.profile.id);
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
        const inputText = [request.boundedContext.name, request.estate ?? '', requirements.text, existingSchema ?? ''].join('\n');
        let costUsd = 0;

        // 1. Learning skill: grow the language with what this requirement says (grounded in the input itself).
        let learned: LearnReport = { added: 0, updated: 0 };
        if (this.deps.learn !== false) {
            const extraction = await this.learnLanguage(request, inputText);
            learned = extraction.learned;
            costUsd += extraction.costUsd;
        }
        const terms = await this.language.terms(profile.id, { boundedContext: request.boundedContext.name });
        const prefill = buildDomainPrefill({ profile, terms, skills: this.skills.filter((skill) => skill.kind === 'analysis'), boundedContext: request.boundedContext.name });

        // 2. Analysis skill: the context map the design has to respect.
        let analysis: BoundaryAnalysis | undefined;
        if (this.deps.analyze !== false) {
            const analysed = await this.analyzeBoundaries(request, inputText, terms, prefill);
            analysis = analysed.analysis;
            costUsd += analysed.costUsd;
        }

        // 3. The design, grounded in the input, the language and the analysis.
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
            (analysis ? `\nBoundary analysis of this context:\n${renderBoundaryAnalysis(analysis)}\n` : '') +
            `\nDesign ONE microservice for this bounded context: a kebab-case service name, the BIAN service domain it implements, ` +
            `its aggregates with typed fields classified PUBLIC | INTERNAL | CONFIDENTIAL | RESTRICTED (RESTRICTED for card numbers, identity documents, ` +
            `dates of birth, credentials and tokens), the commands it accepts and the events they emit, the queries it answers, its dependencies on other services, ` +
            `and whether its API is exposed outside the service mesh. Name things in the domain's ubiquitous language.`;

        // Vocabulary matched to this request (vector index over the glossary): handed to the model after the
        // stable prefill, so the model designs in the bank's words without disturbing the prefix cache.
        const matched = await this.vocabulary.matchPrompt(profile.id, `${request.boundedContext.name}\n${requirements.text}`, { boundedContext: request.boundedContext.name, k: 12 });
        if (matched.matches.length > 0) {
            this.deps.logger.info(`[Vocabulary] ${matched.matches.length} term(s) matched to the request: ${matched.matches.map((match) => match.term.term).join(', ')}`);
        }
        const canonical = async (identifier: string) => {
            const match = await this.vocabulary.canonical(profile.id, identifier, { boundedContext: request.boundedContext.name });
            return match ? { term: match.term.term, kind: match.term.kind, similarity: Math.max(match.lexical, match.semantic) } : undefined;
        };

        // The analysis is context for the model, not vocabulary: an ungrounded analysis must not ground the design.
        const designVocabulary = () => new Set([...vocabularyOf(terms), ...vocabularyFromText(inputText, profile.id, profile.name)]);
        const proposal = await this.deps.cognitive.askLlm(prompt, {
            schema: ServiceDesignSchema,
            schemaName: 'ServiceDesign',
            prefill,
            context: matched.rendered,
            instructions:
                `You are a senior domain engineer at a UAE bank building BIAN-aligned microservices under PCI-DSS v4 and CBUAE regulations. ` +
                `Design for database-per-service, event-driven integration and auditable commands. Never store sensitive authentication data.`,
            // Two designs that differ in one requirement are different services: reuse identical prompts only.
            cache: 'exact',
            priority: 'batch',
            grounding: {
                checks: [
                    semanticVocabularyGrounding<ServiceDesign>({ name: 'design-vocabulary', vocabulary: designVocabulary, select: designIdentifiers, describeVocabulary: `the requirement nor the ${profile.name} ubiquitous language`, canonical }),
                    vocabularyGrounding<ServiceDesign>({
                        name: 'dependency-vocabulary',
                        vocabulary: () => new Set([...designVocabulary(), ...fleetVocabulary()]),
                        select: (design) => design.dependencies.map((dependency, index) => ({ path: `dependencies.${index}.service`, value: dependency.service })),
                        describeVocabulary: 'the requirement nor any domain of the bank'
                    })
                ],
                onFailure: 'report'
            }
        });
        costUsd += proposal.costUsd;
        this.deps.logger.info(
            `[Design] ${profile.name}: model proposed '${proposal.data.serviceName}' (${proposal.data.aggregates.length} aggregate(s), ${proposal.data.commands.length} command(s), ${proposal.data.events.length} event(s))` +
                (proposal.grounding && !proposal.grounding.grounded ? `; ${proposal.grounding.issues.length} ungrounded term(s) need a human` : '')
        );

        const blueprint = applyDomainPolicy(proposal.data, profile, request, this.deps.now, analysis);
        const blocking = blueprint.adjustments.filter((adjustment) => adjustment.severity === 'blocking');
        if (blocking.length > 0) {
            this.deps.logger.warn(`[Policy] ${blocking.length} blocking finding(s) repaired in '${blueprint.design.serviceName}': ${blocking.map((adjustment) => adjustment.rule).join(', ')}`);
        }
        this.deps.logger.info(`[Policy] '${blueprint.design.serviceName}' is ${blueprint.riskLevel} risk (${blueprint.adjustments.length} adjustment(s), fingerprint ${blueprint.fingerprint})`);
        await this.deps.events.publish(
            Topics.AGENT_AUDIT,
            'service.designed',
            {
                domain: profile.id,
                service: blueprint.design.serviceName,
                boundedContext: request.boundedContext.name,
                riskLevel: blueprint.riskLevel,
                adjustments: blueprint.adjustments,
                fingerprint: blueprint.fingerprint,
                grounded: proposal.grounding?.grounded ?? true,
                ungroundedTerms: ungroundedTerms(proposal.grounding),
                learned
            },
            { key: blueprint.design.serviceName }
        );
        return { request, blueprint, learned, analysis, grounding: proposal.grounding, matchedTerms: matched.matches.map((match) => match.term.term), costUsd, cached: proposal.cached, attempts: proposal.attempts };
    }

    async generate(rawBlueprint: unknown, options: GenerateOptions = {}): Promise<{ files: GeneratedFile[]; manifest: ScaffoldManifest; learned: LearnReport }> {
        const blueprint = ServiceBlueprintSchema.parse(rawBlueprint);
        if (blueprint.domain !== this.deps.profile.id) {
            throw new Error(`This is the ${this.deps.profile.id} domain agent; it does not generate ${blueprint.domain} services`);
        }
        const learned = await this.learnFromApprovedDesign(blueprint, options);
        const result = this.generator.generate(blueprint, this.deps.profile);
        this.deps.logger.info(`[Generate] '${blueprint.design.serviceName}': ${result.files.length} file(s), ${result.manifest.files.reduce((total, file) => total + file.bytes, 0)} bytes`);
        return { ...result, learned };
    }

    async develop(rawRequest: unknown): Promise<DevelopResult> {
        const designed = await this.design(rawRequest);
        if (designed.grounding && !designed.grounding.grounded) {
            this.deps.logger.warn(
                `[Grounding] '${designed.blueprint.design.serviceName}' keeps ${designed.grounding.issues.length} ungrounded term(s): ${ungroundedTerms(designed.grounding).join(', ')}. ` +
                    'In a workflow this design waits for a human review before generation; the standalone run generates it and lists the terms.'
            );
        }
        const { files, manifest } = await this.generate(designed.blueprint);
        let writtenTo: string | undefined;
        if (this.deps.outputDir) {
            writtenTo = await writeScaffold(this.deps.outputDir, manifest.serviceName, files);
            this.deps.logger.info(`[Generate] Scaffold written to ${writtenTo}`);
        }
        await this.deps.events.publish(Topics.AGENT_AUDIT, 'service.scaffolded', { domain: this.deps.profile.id, service: manifest.serviceName, files: manifest.files.length, fingerprint: manifest.fingerprint }, { key: manifest.serviceName });
        return { ...designed, manifest, files, writtenTo };
    }

    /** The skill `learn-ubiquitous-language`: terms the requirement names, grounded in the requirement, into the glossary. */
    private async learnLanguage(request: ServiceRequest, inputText: string): Promise<{ learned: LearnReport; costUsd: number }> {
        const skill = skillById('learn-ubiquitous-language', this.skills);
        if (!skill) return { learned: { added: 0, updated: 0 }, costUsd: 0 };
        const known = await this.language.terms(this.deps.profile.id);
        const extraction = await this.deps.cognitive.askSlm(
            `Bounded context: "${request.boundedContext.name}" of the ${this.deps.profile.name} domain.\n` +
                `Input (PII already masked):\n${inputText.slice(0, 12_000)}\n\n` +
                `Extract the ubiquitous language this input introduces. Terms already known (do not repeat them): ${known
                    .slice(0, 80)
                    .map((term) => term.term)
                    .join(', ')}.`,
            {
                schema: GlossaryExtractionSchema,
                schemaName: 'GlossaryExtraction',
                prefill: `# Skill\n${renderSkills([skill])}`,
                instructions: 'You are a domain analyst. Extract only terms that appear in the input; never invent vocabulary.',
                priority: 'batch',
                grounding: {
                    checks: [
                        vocabularyGrounding<GlossaryExtraction>({
                            name: 'extraction-vocabulary',
                            vocabulary: () => vocabularyFromText(inputText),
                            select: (data) => data.terms.map((term, index) => ({ path: `terms.${index}.term`, value: term.term })),
                            describeVocabulary: 'the input (a learning skill records what the business wrote, nothing else)'
                        })
                    ],
                    onFailure: 'report'
                }
            }
        );
        const grounded = extraction.grounding?.grounded ?? true;
        const rejected = new Set(ungroundedTerms(extraction.grounding));
        const learnedAt = (this.deps.now?.() ?? new Date()).toISOString();
        const terms: GlossaryTerm[] = extraction.data.terms
            .filter((term) => !rejected.has(term.term))
            .map((term) => ({
                term: term.term,
                definition: term.definition,
                domain: this.deps.profile.id,
                boundedContext: term.boundedContext ?? request.boundedContext.name,
                kind: term.kind,
                aliases: term.aliases,
                source: 'learned' as const,
                confidence: Math.min(term.confidence, 0.95),
                learnedAt
            }));
        const learned = await this.language.learn(terms);
        this.deps.logger.info(
            `[Learn] ${this.deps.profile.name}: ${learned.added} new term(s), ${learned.updated} updated from "${request.boundedContext.name}"` +
                (grounded ? '' : `; ${rejected.size} invented term(s) discarded: ${Array.from(rejected).join(', ')}`) +
                (extraction.data.invariants.length > 0 ? `; invariants: ${extraction.data.invariants.join(' | ')}` : '')
        );
        return { learned, costUsd: extraction.costUsd };
    }

    /** The skill `analyze-bounded-context` (plus the domain's own skills): the context map, grounded in the input and the language. */
    private async analyzeBoundaries(request: ServiceRequest, inputText: string, terms: GlossaryTerm[], prefill: string): Promise<{ analysis: BoundaryAnalysis; costUsd: number }> {
        const vocabulary = () => new Set([...vocabularyOf(terms), ...vocabularyFromText(inputText), ...fleetVocabulary()]);
        const result = await this.deps.cognitive.askLlm(
            `Bounded context: "${request.boundedContext.name}" of the ${this.deps.profile.name} domain` +
                (request.boundedContext.databases.length > 0 ? ` (currently on ${request.boundedContext.databases.join(', ')})` : '') +
                `.\nRequirements (PII already masked):\n${Sanitizer.maskPii(request.requirements)}\n` +
                (request.existingSchema ? `\nExisting schema:\n${Sanitizer.maskPii(request.existingSchema).slice(0, 8_000)}\n` : '') +
                '\nApply the analysis skills: what this context owns, its upstream and downstream contexts with the integration relationship for each, ' +
                'the invariants one aggregate transaction must protect, the events that cross the boundary, and the risks.',
            {
                schema: BoundaryAnalysisSchema,
                schemaName: 'BoundaryAnalysis',
                prefill,
                instructions: 'You are a domain-driven design lead. Name only contexts, aggregates and events that the requirement, the domain language or another domain of the bank names.',
                priority: 'batch',
                grounding: {
                    checks: [
                        vocabularyGrounding<BoundaryAnalysis>({
                            name: 'analysis-vocabulary',
                            vocabulary,
                            select: (analysis) => [
                                ...analysis.owns.map((value, index) => ({ path: `owns.${index}`, value })),
                                ...analysis.upstream.map((entry, index) => ({ path: `upstream.${index}.context`, value: entry.context })),
                                ...analysis.downstream.map((entry, index) => ({ path: `downstream.${index}.context`, value: entry.context })),
                                ...analysis.integrationEvents.map((value, index) => ({ path: `integrationEvents.${index}`, value }))
                            ],
                            describeVocabulary: 'the requirement nor the language of any domain of the bank'
                        })
                    ],
                    onFailure: 'report'
                }
            }
        );
        if (result.grounding && !result.grounding.grounded) {
            this.deps.logger.warn(`[Analyse] ${request.boundedContext.name}: analysis names ${result.grounding.issues.length} ungrounded element(s) (${ungroundedTerms(result.grounding).join(', ')}); the design is checked against the same vocabulary`);
        }
        return { analysis: result.data, costUsd: result.costUsd };
    }

    /** The skill `learn-from-approved-design` (deterministic): the approved design's names become domain vocabulary. */
    private async learnFromApprovedDesign(blueprint: ServiceBlueprint, options: GenerateOptions): Promise<LearnReport> {
        const learnedAt = (this.deps.now?.() ?? new Date()).toISOString();
        const domain = this.deps.profile.id;
        const context = blueprint.boundedContext;
        const design = blueprint.design;
        const terms: GlossaryTerm[] = [
            ...design.aggregates.map((aggregate) => glossary(domain, context, aggregate.name, 'aggregate', aggregate.description, learnedAt)),
            ...design.commands.map((command) => glossary(domain, context, command.name, 'command', command.description, learnedAt)),
            ...design.events.map((event) => glossary(domain, context, event.name, 'event', event.description, learnedAt)),
            ...design.queries.map((query) => glossary(domain, context, query.name, 'concept', query.description, learnedAt))
        ];
        for (const accepted of options.acceptedTerms ?? []) {
            terms.push({
                term: accepted,
                definition: `Accepted into the ${this.deps.profile.name} vocabulary${options.acceptedBy ? ` by ${options.acceptedBy}` : ''} while reviewing '${design.serviceName}'.`,
                domain,
                boundedContext: context,
                kind: 'concept',
                aliases: [],
                source: 'human',
                confidence: 1,
                learnedAt
            });
        }
        const learned = await this.language.learn(terms);
        if (learned.added + learned.updated > 0) {
            this.deps.logger.info(`[Learn] ${this.deps.profile.name}: approved design '${design.serviceName}' added ${learned.added} term(s) and updated ${learned.updated}${options.acceptedTerms?.length ? ` (${options.acceptedTerms.length} accepted by a human)` : ''}`);
        }
        return learned;
    }
}

function glossary(domain: GlossaryTerm['domain'], boundedContext: string, term: string, kind: GlossaryTerm['kind'], definition: string, learnedAt: string): GlossaryTerm {
    return { term, definition: definition || `${kind} of the ${boundedContext} context.`, domain, boundedContext, kind, aliases: [], source: 'approved-design', confidence: 1, learnedAt };
}

/** Every identifier a design introduces: service, aggregates, fields, commands, queries, events. */
export function designIdentifiers(design: ServiceDesign): TermReference[] {
    return [
        { path: 'serviceName', value: design.serviceName },
        ...design.aggregates.flatMap((aggregate, index) => [
            { path: `aggregates.${index}.name`, value: aggregate.name },
            ...aggregate.fields.map((field, fieldIndex) => ({ path: `aggregates.${index}.fields.${fieldIndex}.name`, value: field.name }))
        ]),
        ...design.commands.map((command, index) => ({ path: `commands.${index}.name`, value: command.name })),
        ...design.queries.map((query, index) => ({ path: `queries.${index}.name`, value: query.name })),
        ...design.events.map((event, index) => ({ path: `events.${index}.name`, value: event.name }))
    ];
}

/** The ungrounded values of a grounding report (deduplicated, in order). */
export function ungroundedTerms(report: GroundingReport | undefined): string[] {
    if (!report) return [];
    return Array.from(new Set(report.issues.map((issue) => issue.term).filter((term): term is string => Boolean(term))));
}

let fleet: Set<string> | undefined;
/** The vocabulary of every domain of the bank: a service may depend on, or integrate with, any of them. */
function fleetVocabulary(): Set<string> {
    if (!fleet) {
        const terms: GlossaryTerm[] = DOMAIN_IDS.flatMap((id) => catalogueGlossary(id));
        fleet = new Set([...vocabularyOf(terms), ...DOMAIN_IDS.flatMap((id) => [id, domainProfile(id).name])]);
    }
    return fleet;
}

/** Writes a scaffold under `<outputDir>/<serviceName>/`; refuses paths that escape it. */
export async function writeScaffold(outputDir: string, serviceName: string, files: GeneratedFile[]): Promise<string> {
    if (!/^[a-z][a-z0-9-]*$/.test(serviceName)) throw new Error(`Unsafe service name '${serviceName}'`);
    return writeFileMap(join(outputDir, serviceName), files);
}
