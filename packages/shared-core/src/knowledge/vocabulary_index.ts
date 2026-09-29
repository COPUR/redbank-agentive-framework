import { createHash } from 'node:crypto';
import type { EmbeddingProvider } from '../ports/embeddings';
import { cosineSimilarity } from '../ports/embeddings';
import type { DomainId } from '../schema/domains';
import { byTerm, identifierTokens, normaliseTerm, termKey, type GlossaryTerm } from './ubiquitous_language';

/**
 * Vocabulary vector index: the ubiquitous language of a domain, embedded with the
 * local embedding model so a prompt (or an identifier a model produced) can be
 * matched against the bank's own terms by *meaning*, not only by spelling.
 *
 * Two consumers, both ahead of any cloud model:
 *   - prompt matching: the terms relevant to a user prompt are retrieved and handed to
 *     the model as "relevant vocabulary" (design in these words) — see `VocabularyMatcher`
 *   - semantic grounding: an identifier that is not in the language is matched to its
 *     nearest canonical term ("use Cardholder, not cardOwner") before it counts as a
 *     hallucination — see `semanticVocabularyGrounding`
 *
 * Retrieval is hybrid. Every search produces a lexical ranking (whole-term and
 * alias matches, then word overlap) and a semantic ranking (cosine similarity of
 * the embeddings) and fuses them with reciprocal rank fusion (RRF, k = 60); the
 * `threshold` applies to the better of the two raw scores so it stays
 * interpretable (0–1). One document per term: `term (kind): definition. Also: aliases`.
 *
 * Adapters: `InMemoryVocabularyIndex` (brute-force cosine — a domain glossary has
 * tens to a few hundred terms, where a scan beats any index) and
 * `PgVectorVocabularyIndex` (shared between workers; HNSW cosine index for large,
 * learned glossaries — `data/migrations/005_domain_vocabulary_embeddings.sql`).
 */
export interface VocabularyMatch {
    term: GlossaryTerm;
    /** Fused score (reciprocal rank fusion in prompt mode, weighted similarity in identifier mode); use for ordering only. */
    score: number;
    /** Cosine similarity of the query embedding and the term document (0–1, clipped). */
    semantic: number;
    /** 1 = the query names the term or an alias; otherwise the share of the term's words the query contains. */
    lexical: number;
    /** Which ranking(s) put the term in the result. */
    matchedBy: Array<'lexical' | 'semantic'>;
}

export interface VocabularySearchOptions {
    /** Results returned (default 8). */
    k?: number;
    /** Minimum of max(semantic, lexical) for a term to count (default 0.35). */
    threshold?: number;
    /** Restrict to this bounded context plus domain-wide terms. */
    boundedContext?: string;
    /** `hybrid` (default) fuses both rankings; the others use one. */
    strategy?: 'hybrid' | 'semantic' | 'lexical';
    /**
     * How the lexical score is computed. `prompt` (default): the share of the term's words the
     * query contains — a long prompt that names a term scores it 1. `identifier`: the query is one
     * identifier (`cardOwner`) and the score is the word overlap between the two (Jaccard), so a
     * single shared common word does not make an unrelated term the nearest one.
     */
    mode?: 'prompt' | 'identifier';
}

export interface IndexReport {
    /** Terms embedded in this call. */
    embedded: number;
    /** Terms whose document was unchanged (embedding reused). */
    reused: number;
    /** Terms removed because they left the glossary. */
    removed: number;
}

export interface VocabularyIndex {
    readonly name: string;
    /** Brings the index of `domain` in line with `terms` (embeds new or changed documents, drops departed ones). */
    index(domain: DomainId, terms: GlossaryTerm[]): Promise<IndexReport>;
    search(domain: DomainId, query: string, options?: VocabularySearchOptions): Promise<VocabularyMatch[]>;
    /** Terms currently indexed for `domain`. */
    size(domain: DomainId): Promise<number>;
}

/** Stored per term: the text that was embedded, its fingerprint, the embedding, the term itself. */
export interface VocabularyDocument {
    key: string;
    term: GlossaryTerm;
    text: string;
    fingerprint: string;
    embedding: number[];
}

export const RRF_K = 60;
const DEFAULT_K = 8;
const DEFAULT_THRESHOLD = 0.35;

/** The text embedded for a term. Stable for a stable term, so re-indexing is free. */
export function termDocument(term: GlossaryTerm): string {
    const aliases = term.aliases.length > 0 ? ` Also called: ${term.aliases.join(', ')}.` : '';
    const scope = term.boundedContext ? ` Bounded context: ${term.boundedContext}.` : '';
    return `${term.term} (${term.kind}): ${term.definition}${aliases}${scope}`;
}

export function documentFingerprint(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Words of a query or identifier, lower-cased, whole and split (`cardOwner` → cardowner, card, owner). */
export function queryTokens(text: string): Set<string> {
    const tokens = new Set<string>();
    for (const raw of text.split(/[^A-Za-z0-9]+/)) {
        if (!raw) continue;
        tokens.add(raw.toLowerCase());
        for (const token of identifierTokens(raw)) tokens.add(token);
    }
    tokens.delete('');
    return tokens;
}

/** A query prepared for lexical scoring: its tokens and its words as one lower-case phrase. */
export interface PreparedQuery {
    tokens: Set<string>;
    /** `" the primary account number of the card "` — padded so phrase containment is word-bounded. */
    phrase: string;
}

export function prepareQuery(text: string): PreparedQuery {
    const words = text
        .split(/[^A-Za-z0-9]+/)
        .flatMap((raw) => (raw ? identifierTokens(raw) : []))
        .join(' ');
    return { tokens: queryTokens(text), phrase: ` ${words} ` };
}

function phraseOf(text: string): string {
    return identifierTokens(text).join(' ');
}

/**
 * Lexical score of a term for a query.
 *
 * `prompt` mode: 1 when the query contains the term or an alias (as a whole word,
 * a compound or a multi-word phrase); otherwise the fraction of the term's words
 * (term + aliases, deduplicated) that the query contains. `identifier` mode: 1 when
 * the identifier *is* the term or an alias; otherwise the Jaccard overlap of the
 * two word sets. Words shorter than three characters do not count.
 */
export function lexicalScore(query: Set<string> | PreparedQuery, term: GlossaryTerm, mode: 'prompt' | 'identifier' = 'prompt', weights?: Map<string, number>): number {
    const prepared: PreparedQuery = query instanceof Set ? { tokens: query, phrase: ` ${Array.from(query).join(' ')} ` } : query;
    const compact = new Set(Array.from(prepared.tokens).map(normaliseTerm));
    const phrases = [term.term, ...term.aliases];
    if (mode === 'prompt') {
        for (const phrase of phrases) {
            if (compact.has(normaliseTerm(phrase))) return 1;
            const words = phraseOf(phrase);
            if (words.includes(' ') && prepared.phrase.includes(` ${words} `)) return 1;
        }
    } else {
        const wholeQuery = normaliseTerm(Array.from(prepared.tokens).sort((a, b) => b.length - a.length)[0] ?? '');
        for (const phrase of phrases) if (wholeQuery && normaliseTerm(phrase) === wholeQuery) return 1;
    }
    const words = termWords(term);
    if (words.size === 0) return 0;
    const queryWords = new Set(Array.from(prepared.tokens).filter((token) => token.length >= 3));
    if (mode === 'prompt') {
        // Coverage weighted by how distinctive each word is in the glossary: "card" in the cards
        // domain says little, "chargeback" says a lot.
        let hit = 0;
        let total = 0;
        for (const word of words) {
            const weight = weights?.get(word) ?? 1;
            total += weight;
            if (queryWords.has(word)) hit += weight;
        }
        return total === 0 ? 0 : hit / total;
    }
    let hits = 0;
    for (const word of words) if (queryWords.has(word)) hits += 1;
    const union = new Set([...words, ...queryWords]).size;
    return union === 0 ? 0 : hits / union;
}

/** The words of a term and its aliases (three letters or more). */
export function termWords(term: GlossaryTerm): Set<string> {
    const words = new Set<string>();
    for (const phrase of [term.term, ...term.aliases]) for (const token of identifierTokens(phrase)) if (token.length >= 3) words.add(token);
    return words;
}

/**
 * Inverse document frequency of every word across a glossary: 1 for a word one
 * term uses, 1 / (1 + log2(df)) for a word `df` terms use.
 */
export function wordWeights(terms: Iterable<GlossaryTerm>): Map<string, number> {
    const frequency = new Map<string, number>();
    for (const term of terms) for (const word of termWords(term)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    return new Map(Array.from(frequency.entries()).map(([word, df]) => [word, 1 / (1 + Math.log2(df))]));
}

/** Reciprocal rank fusion of several rankings (each an ordered list of keys). */
export function reciprocalRankFusion(rankings: string[][], k = RRF_K): Map<string, number> {
    const fused = new Map<string, number>();
    for (const ranking of rankings) {
        ranking.forEach((key, index) => fused.set(key, (fused.get(key) ?? 0) + 1 / (k + index + 1)));
    }
    return fused;
}

/**
 * Shared search logic: adapters provide the documents of a domain and the
 * semantic candidates for a query embedding; the fusion and the thresholds live here.
 */
export abstract class VocabularyIndexBase implements VocabularyIndex {
    abstract readonly name: string;

    constructor(protected readonly embeddings: EmbeddingProvider) {}

    abstract index(domain: DomainId, terms: GlossaryTerm[]): Promise<IndexReport>;
    abstract size(domain: DomainId): Promise<number>;
    /** Every document of the domain (lexical ranking, small sets). */
    protected abstract documents(domain: DomainId): Promise<VocabularyDocument[]>;
    /** The `limit` documents nearest to `embedding`, with cosine similarity, best first. */
    protected abstract semanticCandidates(domain: DomainId, embedding: number[], limit: number): Promise<Array<{ document: VocabularyDocument; similarity: number }>>;

    async search(domain: DomainId, query: string, options: VocabularySearchOptions = {}): Promise<VocabularyMatch[]> {
        const k = options.k ?? DEFAULT_K;
        const threshold = options.threshold ?? DEFAULT_THRESHOLD;
        const strategy = options.strategy ?? 'hybrid';
        const inScope = (term: GlossaryTerm) => !options.boundedContext || !term.boundedContext || term.boundedContext.toLowerCase() === options.boundedContext.toLowerCase();

        const documents = (await this.documents(domain)).filter((document) => inScope(document.term));
        if (documents.length === 0) return [];
        const byKey = new Map(documents.map((document) => [document.key, document]));

        const mode = options.mode ?? 'prompt';
        const prepared = prepareQuery(query);
        const lexical = new Map<string, number>();
        if (strategy !== 'semantic') {
            const weights = mode === 'prompt' ? wordWeights(documents.map((document) => document.term)) : undefined;
            for (const document of documents) {
                const score = lexicalScore(prepared, document.term, mode, weights);
                if (score > 0) lexical.set(document.key, score);
            }
        }

        const semantic = new Map<string, number>();
        if (strategy !== 'lexical') {
            const embedding = await this.embeddings.embed(query);
            // Over-fetch so a candidate outside the bounded context does not cost a slot.
            for (const candidate of await this.semanticCandidates(domain, embedding, Math.max(k * 3, 24))) {
                if (!byKey.has(candidate.document.key)) continue;
                semantic.set(candidate.document.key, Math.max(0, Math.min(1, candidate.similarity)));
            }
        }

        // Prompt mode fuses the two *rankings* (RRF): a long prompt's lexical hits and cosine scores live
        // on different scales, and rank fusion is robust to that. Identifier mode fuses the *scores*
        // (semantic 0.7, lexical 0.3): the nearest canonical term is a meaning question, and a single
        // shared common word must not outrank a close meaning.
        const lexicalRanking = Array.from(lexical.entries()).sort(([, a], [, b]) => b - a).map(([key]) => key);
        const semanticRanking = Array.from(semantic.entries()).sort(([, a], [, b]) => b - a).map(([key]) => key);
        let fused: Map<string, number>;
        if (strategy !== 'hybrid') fused = reciprocalRankFusion([strategy === 'lexical' ? lexicalRanking : semanticRanking]);
        else if (mode === 'identifier') {
            fused = new Map<string, number>();
            for (const key of new Set([...lexicalRanking, ...semanticRanking])) fused.set(key, 0.7 * (semantic.get(key) ?? 0) + 0.3 * (lexical.get(key) ?? 0));
        } else fused = reciprocalRankFusion([lexicalRanking, semanticRanking]);

        const matches: VocabularyMatch[] = [];
        for (const [key, score] of fused) {
            const document = byKey.get(key)!;
            const lexicalValue = lexical.get(key) ?? 0;
            const semanticValue = semantic.get(key) ?? 0;
            if (Math.max(lexicalValue, semanticValue) < threshold) continue;
            const matchedBy: VocabularyMatch['matchedBy'] = [];
            if (lexicalValue > 0) matchedBy.push('lexical');
            if (semanticValue > 0) matchedBy.push('semantic');
            matches.push({ term: document.term, score, semantic: semanticValue, lexical: lexicalValue, matchedBy });
        }
        return matches.sort((a, b) => b.score - a.score || Math.max(b.lexical, b.semantic) - Math.max(a.lexical, a.semantic) || byTerm(a.term, b.term)).slice(0, k);
    }

    /** Embeds the documents that changed, reusing the rest; the adapter persists the result. */
    protected async reconcile(terms: GlossaryTerm[], existing: Map<string, VocabularyDocument>): Promise<{ documents: VocabularyDocument[]; report: IndexReport }> {
        const report: IndexReport = { embedded: 0, reused: 0, removed: 0 };
        const documents: VocabularyDocument[] = [];
        const seen = new Set<string>();
        for (const term of terms) {
            const key = termKey(term);
            if (seen.has(key)) continue;
            seen.add(key);
            const text = termDocument(term);
            const fingerprint = documentFingerprint(text);
            const current = existing.get(key);
            if (current && current.fingerprint === fingerprint) {
                documents.push({ ...current, term });
                report.reused += 1;
                continue;
            }
            documents.push({ key, term, text, fingerprint, embedding: await this.embeddings.embed(text) });
            report.embedded += 1;
        }
        report.removed = Array.from(existing.keys()).filter((key) => !seen.has(key)).length;
        return { documents, report };
    }
}

/** In-process index: mock mode, tests, single-worker demos. */
export class InMemoryVocabularyIndex extends VocabularyIndexBase {
    readonly name = 'in-memory-vocabulary-index';
    private readonly domains = new Map<DomainId, Map<string, VocabularyDocument>>();

    async index(domain: DomainId, terms: GlossaryTerm[]): Promise<IndexReport> {
        const existing = this.domains.get(domain) ?? new Map<string, VocabularyDocument>();
        const { documents, report } = await this.reconcile(terms, existing);
        this.domains.set(domain, new Map(documents.map((document) => [document.key, document])));
        return report;
    }

    async size(domain: DomainId): Promise<number> {
        return this.domains.get(domain)?.size ?? 0;
    }

    protected async documents(domain: DomainId): Promise<VocabularyDocument[]> {
        return Array.from(this.domains.get(domain)?.values() ?? []);
    }

    protected async semanticCandidates(domain: DomainId, embedding: number[], limit: number): Promise<Array<{ document: VocabularyDocument; similarity: number }>> {
        return (await this.documents(domain))
            .map((document) => ({ document, similarity: cosineSimilarity(embedding, document.embedding) }))
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);
    }
}
