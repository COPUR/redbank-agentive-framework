import { z } from 'zod';
import type { DomainProfile } from '../schema/domains';
import { renderSkills, skillsFor, type Skill } from './skills';
import { byTerm, TermKindSchema, type GlossaryTerm } from './ubiquitous_language';

/**
 * The *prefill* of a domain prompt: everything the model should know before it
 * reads the task. It is deliberately stable across requests of the same domain
 * (sorted terms, catalogue-ordered skills, no timestamps) and is placed at the
 * very start of the system prompt, so an inference engine with prefix caching
 * (vLLM automatic prefix caching, SGLang RadixAttention) computes it once and
 * reuses the KV cache for every design in the domain.
 *
 * Layout: domain frame → ubiquitous language → skills → (optional) analysis.
 * Variable content (the requirement itself) belongs in the user turn.
 */
export interface DomainPrefillInput {
    profile: DomainProfile;
    terms: GlossaryTerm[];
    skills?: Skill[];
    /** Restrict the glossary section to this bounded context plus domain-wide terms. */
    boundedContext?: string;
    /** Upper bound on glossary terms rendered (most confident first, then alphabetical). */
    maxTerms?: number;
}

export function buildDomainPrefill(input: DomainPrefillInput): string {
    const { profile } = input;
    const skills = input.skills ?? skillsFor(profile.id, 'analysis');
    const terms = selectTerms(input.terms, input.boundedContext, input.maxTerms ?? 120);
    const byKind = new Map<string, GlossaryTerm[]>();
    for (const term of terms) {
        const list = byKind.get(term.kind) ?? [];
        list.push(term);
        byKind.set(term.kind, list);
    }
    const glossary = TermKindSchema.options
        .filter((kind) => byKind.has(kind))
        .map((kind) => {
            const lines = byKind.get(kind)!.map((term) => `- ${term.term}${term.aliases.length > 0 ? ` (also: ${term.aliases.join(', ')})` : ''}: ${term.definition}`);
            return `${kind}:\n${lines.join('\n')}`;
        })
        .join('\n');

    return [
        `# Domain knowledge: ${profile.name} (${profile.id})`,
        profile.description,
        `BIAN service domains: ${profile.bianServiceDomains.join(', ')}.`,
        `Regulatory frame: ${profile.regulations.join('; ')}. PCI-DSS scope: ${profile.pciScope}. Data classification ceiling: ${profile.dataClassification}. Data residency: UAE.`,
        '',
        '## Ubiquitous language',
        'Design in these terms. A name that appears in neither this language nor the requirement is treated as ungrounded: use an established term or leave it out.',
        glossary,
        '',
        '## Skills applied to every design in this domain',
        renderSkills(skills)
    ].join('\n');
}

function selectTerms(terms: GlossaryTerm[], boundedContext: string | undefined, maxTerms: number): GlossaryTerm[] {
    return terms
        .filter((term) => !term.boundedContext || !boundedContext || term.boundedContext.toLowerCase() === boundedContext.toLowerCase())
        .sort((a, b) => b.confidence - a.confidence || byTerm(a, b))
        .slice(0, maxTerms)
        .sort(byTerm);
}

/** What a learning skill asks the model for: the vocabulary found in an input. */
export const GlossaryExtractionSchema = z.object({
    terms: z
        .array(
            z.object({
                term: z.string().min(1).max(120).describe('The term exactly as the business writes it'),
                kind: TermKindSchema,
                definition: z.string().min(1).max(600),
                aliases: z.array(z.string().min(1).max(120)).max(8).default([]),
                boundedContext: z.string().max(120).optional(),
                confidence: z.number().min(0).max(1).describe('How clearly the input defines the term')
            })
        )
        .max(60),
    /** Rules stated in the input that a design must respect. */
    invariants: z.array(z.string().min(1).max(300)).max(20).default([])
});
export type GlossaryExtraction = z.infer<typeof GlossaryExtractionSchema>;

/** What the boundary-analysis skill asks the model for. */
export const BoundaryAnalysisSchema = z.object({
    owns: z.array(z.string().min(1).max(120)).min(1).max(20).describe('Aggregates this context owns'),
    upstream: z
        .array(z.object({ context: z.string().min(1).max(120), relationship: z.enum(['customer-supplier', 'conformist', 'anti-corruption-layer', 'open-host-service', 'published-language']), purpose: z.string().max(300) }))
        .max(20)
        .default([]),
    downstream: z
        .array(z.object({ context: z.string().min(1).max(120), relationship: z.enum(['customer-supplier', 'conformist', 'anti-corruption-layer', 'open-host-service', 'published-language']), purpose: z.string().max(300) }))
        .max(20)
        .default([]),
    invariants: z.array(z.string().min(1).max(300)).max(20).default([]),
    integrationEvents: z.array(z.string().min(1).max(120)).max(40).default([]),
    risks: z.array(z.string().min(1).max(300)).max(20).default([])
});
export type BoundaryAnalysis = z.infer<typeof BoundaryAnalysisSchema>;

/** Renders an analysis as the last (variable) section of a prefill or as documentation. */
export function renderBoundaryAnalysis(analysis: BoundaryAnalysis): string {
    const relation = (entries: BoundaryAnalysis['upstream']) => (entries.length > 0 ? entries.map((entry) => `- ${entry.context} (${entry.relationship}): ${entry.purpose}`).join('\n') : '- none');
    return [
        `Owns: ${analysis.owns.join(', ')}`,
        `Upstream:\n${relation(analysis.upstream)}`,
        `Downstream:\n${relation(analysis.downstream)}`,
        `Invariants:\n${analysis.invariants.length > 0 ? analysis.invariants.map((item) => `- ${item}`).join('\n') : '- none stated'}`,
        `Integration events: ${analysis.integrationEvents.join(', ') || 'none'}`,
        `Risks:\n${analysis.risks.length > 0 ? analysis.risks.map((item) => `- ${item}`).join('\n') : '- none stated'}`
    ].join('\n');
}
