import type { Logger } from '../logger';
import { metrics } from '../metrics';
import type { DomainId } from '../schema/domains';
import type { GlossaryTerm, TermQuery, UbiquitousLanguage } from './ubiquitous_language';
import type { IndexReport, VocabularyIndex, VocabularyMatch, VocabularySearchOptions } from './vocabulary_index';

const matched = metrics.histogram('vocabulary_prompt_matches', 'Glossary terms matched to a prompt before inference', ['domain']);
const canonicalLookups = metrics.counter('vocabulary_canonical_lookups_total', 'Nearest-canonical-term lookups for identifiers outside the language', ['domain', 'outcome']);

export interface VocabularyMatcherOptions {
    language: UbiquitousLanguage;
    index: VocabularyIndex;
    logger?: Logger;
    /** Defaults for `matchPrompt` (k 8, threshold 0.35). */
    search?: Pick<VocabularySearchOptions, 'k' | 'threshold'>;
    /** Minimum similarity for `canonical()` to propose a term (default 0.55). */
    canonicalThreshold?: number;
}

export interface PromptMatch {
    domain: DomainId;
    matches: VocabularyMatch[];
    /** Text block for the model: the matched terms with their definitions, or an empty string. */
    rendered: string;
    indexed: IndexReport;
}

/**
 * Matches prompts and identifiers against a domain's ubiquitous language.
 *
 * Before inference, `matchPrompt` retrieves the terms a request is about and
 * renders them as a "relevant vocabulary" block. The block is request-specific,
 * so it is placed *after* the stable domain prefill (`AskJsonOptions.context`,
 * end of the system prompt): the prefix cache keeps hitting on the prefill and
 * the model still sees the bank's words for exactly this request.
 *
 * After inference, `canonical` answers "which established term is this unknown
 * identifier closest to?" — the semantic grounding check turns a near miss into
 * a concrete correction and only escalates true unknowns to a human.
 *
 * The index is brought in line with the glossary on every use; unchanged terms
 * are not re-embedded, so this costs one embedding per new term.
 */
export class VocabularyMatcher {
    private readonly canonicalThreshold: number;

    constructor(private readonly options: VocabularyMatcherOptions) {
        this.canonicalThreshold = options.canonicalThreshold ?? 0.55;
    }

    get index(): VocabularyIndex {
        return this.options.index;
    }

    /** Embeds what the glossary has that the index has not (new or changed terms only). */
    async ensureIndexed(domain: DomainId, query?: TermQuery): Promise<IndexReport> {
        const terms = await this.options.language.terms(domain, query);
        const report = await this.options.index.index(domain, terms);
        if (report.embedded > 0 || report.removed > 0) {
            this.options.logger?.info(`[Vocabulary] ${domain}: ${report.embedded} term(s) embedded, ${report.reused} reused, ${report.removed} removed (${this.options.index.name})`);
        }
        return report;
    }

    async matchPrompt(domain: DomainId, prompt: string, options: VocabularySearchOptions = {}): Promise<PromptMatch> {
        const indexed = await this.ensureIndexed(domain, { boundedContext: options.boundedContext });
        const matches = await this.options.index.search(domain, prompt, { ...this.options.search, ...options });
        matched.observe({ domain }, matches.length);
        this.options.logger?.debug(`[Vocabulary] ${domain}: ${matches.length} term(s) matched to the prompt: ${matches.map((match) => `${match.term.term} (${match.matchedBy.join('+')} ${Math.max(match.lexical, match.semantic).toFixed(2)})`).join(', ') || 'none'}`);
        return { domain, matches, rendered: renderRelevantVocabulary(matches), indexed };
    }

    /** The nearest established term for an identifier that is not in the language, when it is close enough. */
    async canonical(domain: DomainId, identifier: string, options: { boundedContext?: string; threshold?: number } = {}): Promise<VocabularyMatch | undefined> {
        await this.ensureIndexed(domain, { boundedContext: options.boundedContext });
        const threshold = options.threshold ?? this.canonicalThreshold;
        const [best] = await this.options.index.search(domain, identifier.replace(/([a-z0-9])([A-Z])/g, '$1 $2'), { k: 1, threshold, boundedContext: options.boundedContext, mode: 'identifier' });
        canonicalLookups.inc({ domain, outcome: best ? 'suggested' : 'none' });
        return best;
    }
}

/** The "relevant vocabulary" block for the model; empty when nothing matched. */
export function renderRelevantVocabulary(matches: VocabularyMatch[]): string {
    if (matches.length === 0) return '';
    const lines = matches.map(({ term }) => `- ${term.term} (${term.kind}): ${term.definition}${term.aliases.length > 0 ? ` Also called: ${term.aliases.join(', ')}.` : ''}`);
    return ['## Vocabulary relevant to this request', 'Name these concepts exactly as below when the request is about them:', ...lines].join('\n');
}

/** Terms as `Term (kind)` for logs and notes. */
export function describeTerms(terms: GlossaryTerm[]): string {
    return terms.map((term) => `${term.term} (${term.kind})`).join(', ');
}
