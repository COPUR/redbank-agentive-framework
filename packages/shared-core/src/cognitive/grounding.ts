import { identifierTokens } from '../knowledge/ubiquitous_language';

/**
 * Grounding: hallucination detection for structured model output.
 *
 * Zod validation proves an answer has the right *shape*; it cannot tell whether
 * the names, references and figures in it are real. Grounding checks run after
 * validation and compare the answer with what the model was actually given —
 * the input text, the domain's ubiquitous language, the regulatory corpus,
 * numeric bounds, cross-field consistency. An issue is fed back into the
 * self-healing loop exactly like a validator issue; what still fails after the
 * retries is either rejected or handed to a human (`onFailure: 'report'`).
 */
export interface GroundingIssue {
    /** Name of the check that raised it. */
    check: string;
    /** JSON path of the offending value, e.g. `aggregates.0.fields.3.name`. */
    path: string;
    message: string;
    /** The ungrounded value, when the issue is about one term. */
    term?: string;
    /** The established term the value should be replaced with, when the vocabulary index found one close enough. */
    suggestion?: string;
}

export interface GroundingContext {
    attempt: number;
    prompt: string;
}

export interface GroundingCheck<T> {
    name: string;
    run(data: T, context: GroundingContext): GroundingIssue[] | Promise<GroundingIssue[]>;
}

export interface GroundingOptions<T> {
    checks: GroundingCheck<T>[];
    /**
     * `reject` (default): an answer that is still ungrounded after the retries raises
     * `LlmOutputInvalidError`. `report`: the last answer is returned with its issues so the
     * caller can escalate to a human instead of guessing.
     */
    onFailure?: 'reject' | 'report';
}

export interface GroundingReport {
    checks: string[];
    /** Issues of the answer that was returned (empty when grounded). */
    issues: GroundingIssue[];
    /** Attempts whose answer was rejected by grounding before a grounded one arrived. */
    rejectedAttempts: number;
    grounded: boolean;
}

export interface TermReference {
    path: string;
    value: string;
}

export type ReferenceSelector<T> = (data: T) => TermReference[];

/** Words any identifier may use without being "in the language": structural, technical, temporal. */
export const GENERIC_TOKENS: ReadonlySet<string> = new Set([
    'id', 'ids', 'key', 'ref', 'reference', 'uuid', 'code', 'type', 'kind', 'name', 'label', 'title', 'description', 'note', 'notes', 'comment',
    'status', 'state', 'stage', 'flag', 'is', 'has', 'was', 'not', 'no', 'yes', 'new', 'old', 'current', 'previous', 'next', 'last', 'first',
    'count', 'total', 'sum', 'number', 'amount', 'value', 'values', 'min', 'max', 'limit', 'size', 'length', 'index', 'version',
    'at', 'on', 'by', 'of', 'to', 'from', 'for', 'in', 'with', 'per',
    'date', 'time', 'timestamp', 'created', 'updated', 'deleted', 'expires', 'expired', 'expiry', 'expiration', 'since', 'until', 'start', 'end', 'daily', 'weekly', 'monthly', 'yearly',
    'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'hour', 'hours', 'minute', 'minutes',
    'get', 'list', 'find', 'search', 'set', 'add', 'remove', 'create', 'update', 'delete', 'cancel', 'close', 'open', 'submit', 'record', 'register', 'apply', 'issue', 'request', 'response', 'result', 'outcome', 'reason',
    'service', 'api', 'internal', 'external', 'source', 'target', 'input', 'output', 'data', 'info', 'information', 'detail', 'details', 'summary', 'item', 'items', 'entry', 'entries',
    'gateway', 'engine', 'adapter', 'connector', 'hub', 'platform', 'provider', 'registry', 'vault', 'client', 'server', 'endpoint', 'queue', 'topic', 'stream', 'batch', 'job', 'scheduler', 'worker', 'proxy', 'bridge', 'store', 'repository',
    'string', 'integer', 'decimal', 'boolean', 'json', 'enum', 'text', 'currency', 'active', 'inactive', 'enabled', 'disabled', 'pending', 'completed', 'failed', 'success',
    'customer', 'account', 'bank', 'user', 'owner', 'party', 'channel', 'core', 'legacy', 'system', 'context', 'domain'
]);

/** Lower-case, letters and digits, British/American spelling folded, light stemming. */
export function normaliseToken(token: string): string {
    let value = token.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/z/g, 's');
    if (value.length > 4 && value.endsWith('s') && !value.endsWith('ss')) value = value.slice(0, -1);
    if (value.length > 5 && value.endsWith('ation')) value = value.slice(0, -5) + 'e';
    if (value.length > 4 && value.endsWith('ing')) value = value.slice(0, -3);
    else if (value.length > 4 && value.endsWith('ed')) value = value.slice(0, -2);
    if (value.length > 3 && value.endsWith('e')) value = value.slice(0, -1);
    return value;
}

/**
 * Every word of a text (and of the identifiers inside it), lower-cased but not
 * stemmed: the grounding check normalises vocabulary and answer with the same
 * function exactly once, so stemming is never applied twice.
 */
export function vocabularyFromText(...texts: string[]): Set<string> {
    const vocabulary = new Set<string>();
    for (const text of texts) {
        for (const raw of text.split(/[^A-Za-z0-9]+/)) {
            if (!raw) continue;
            vocabulary.add(raw.toLowerCase());
            for (const token of identifierTokens(raw)) vocabulary.add(token);
        }
    }
    vocabulary.delete('');
    return vocabulary;
}

export interface VocabularyGroundingOptions<T> {
    name?: string;
    /** Words the answer may use (the input's, the glossary's); evaluated per call so learned terms count. */
    vocabulary: Iterable<string> | (() => Iterable<string>);
    /** Which values of the answer are identifiers that must be grounded. */
    select: ReferenceSelector<T>;
    /** Extra allowed words for this call. */
    allow?: Iterable<string>;
    /** Tokens shorter than this are ignored (default 3). */
    minTokenLength?: number;
    /** What the vocabulary is called in the issue message. */
    describeVocabulary?: string;
}

/**
 * Every word of every selected identifier must exist in the vocabulary (or be a
 * generic word). `CardAccount` is grounded by "card" and "account"; `loyaltyTier`
 * in a cards design that never mentions loyalty is not.
 */
export function vocabularyGrounding<T>(options: VocabularyGroundingOptions<T>): GroundingCheck<T> {
    const name = options.name ?? 'vocabulary';
    const minLength = options.minTokenLength ?? 3;
    const described = options.describeVocabulary ?? "the input or the domain's ubiquitous language";
    return {
        name,
        run(data) {
            const source = typeof options.vocabulary === 'function' ? options.vocabulary() : options.vocabulary;
            const known = new Set<string>();
            for (const word of source) known.add(normaliseToken(word));
            for (const word of options.allow ?? []) known.add(normaliseToken(word));
            const issues: GroundingIssue[] = [];
            for (const reference of options.select(data)) {
                // A known compound (`emiratesId` when the language has `emiratesid`) is grounded as a whole.
                if (known.has(normaliseToken(reference.value))) continue;
                const tokens = identifierTokens(reference.value).filter((token) => token.length >= minLength);
                const ungrounded = tokens.filter((token) => {
                    const normalised = normaliseToken(token);
                    return !known.has(normalised) && !GENERIC_TOKENS.has(token.toLowerCase()) && !GENERIC_TOKENS.has(normalised);
                });
                if (ungrounded.length === 0) continue;
                issues.push({
                    check: name,
                    path: reference.path,
                    term: reference.value,
                    message: `'${reference.value}' uses ${Array.from(new Set(ungrounded)).map((token) => `"${token}"`).join(', ')}, which appears in neither ${described}; use an established term or remove it`
                });
            }
            return issues;
        }
    };
}

export interface CanonicalTermMatch {
    term: string;
    kind?: string;
    /** Similarity that justified the suggestion (0–1). */
    similarity: number;
}

export interface SemanticVocabularyGroundingOptions<T> extends VocabularyGroundingOptions<T> {
    /** The nearest established term for an unknown identifier, or `undefined` when nothing is close enough (see `VocabularyMatcher.canonical`). */
    canonical: (identifier: string) => Promise<CanonicalTermMatch | undefined> | CanonicalTermMatch | undefined;
}

/**
 * The vocabulary check, then the vector index: an identifier outside the language
 * that is *close* to an established term ("cardOwner" → Cardholder, "card holder")
 * becomes a correction the self-healing loop can apply, instead of a hallucination
 * a human must review. Only what has no near neighbour stays a plain issue.
 */
export function semanticVocabularyGrounding<T>(options: SemanticVocabularyGroundingOptions<T>): GroundingCheck<T> {
    const lexical = vocabularyGrounding({ ...options, name: options.name ?? 'vocabulary' });
    return {
        name: lexical.name,
        async run(data, context) {
            const issues = await lexical.run(data, context);
            const resolved: GroundingIssue[] = [];
            const cache = new Map<string, CanonicalTermMatch | undefined>();
            for (const issue of issues) {
                if (!issue.term) {
                    resolved.push(issue);
                    continue;
                }
                if (!cache.has(issue.term)) cache.set(issue.term, await options.canonical(issue.term));
                const match = cache.get(issue.term);
                if (!match) {
                    resolved.push(issue);
                    continue;
                }
                resolved.push({
                    ...issue,
                    suggestion: match.term,
                    message: `'${issue.term}' is not in ${options.describeVocabulary ?? "the domain's ubiquitous language"}; the closest established term is '${match.term}'${match.kind ? ` (${match.kind})` : ''} (similarity ${match.similarity.toFixed(2)}) — use it instead`
                });
            }
            return resolved;
        }
    };
}

export interface CitationGroundingOptions<T> {
    name?: string;
    select: ReferenceSelector<T>;
    /** True when the reference exists (a rule id in the corpus, a service in the catalogue…). */
    resolve: (value: string) => boolean | Promise<boolean>;
    describe?: string;
}

/** Every selected reference must resolve against a source of truth. */
export function citationGrounding<T>(options: CitationGroundingOptions<T>): GroundingCheck<T> {
    const name = options.name ?? 'citation';
    return {
        name,
        async run(data) {
            const issues: GroundingIssue[] = [];
            for (const reference of options.select(data)) {
                if (await options.resolve(reference.value)) continue;
                issues.push({ check: name, path: reference.path, term: reference.value, message: `'${reference.value}' does not exist in ${options.describe ?? 'the reference data'}; cite only what exists` });
            }
            return issues;
        }
    };
}

export interface NumericBoundsOptions<T> {
    name?: string;
    select: (data: T) => Array<{ path: string; value: number }>;
    min?: number;
    max?: number;
    unit?: string;
}

/** Figures outside a plausible range are the numeric form of a hallucination. */
export function numericBounds<T>(options: NumericBoundsOptions<T>): GroundingCheck<T> {
    const name = options.name ?? 'bounds';
    return {
        name,
        run(data) {
            const issues: GroundingIssue[] = [];
            for (const { path, value } of options.select(data)) {
                if (!Number.isFinite(value) || (options.min !== undefined && value < options.min) || (options.max !== undefined && value > options.max)) {
                    const range = [options.min !== undefined ? `>= ${options.min}` : '', options.max !== undefined ? `<= ${options.max}` : ''].filter(Boolean).join(' and ');
                    issues.push({ check: name, path, message: `${value}${options.unit ? ` ${options.unit}` : ''} is outside the plausible range (${range || 'finite'})` });
                }
            }
            return issues;
        }
    };
}

/** A named predicate over the whole answer (cross-field consistency, domain rules). */
export function consistency<T>(name: string, run: (data: T) => GroundingIssue[] | Promise<GroundingIssue[]>): GroundingCheck<T> {
    return { name, run };
}

export async function runGroundingChecks<T>(checks: GroundingCheck<T>[], data: T, context: GroundingContext): Promise<GroundingIssue[]> {
    const issues: GroundingIssue[] = [];
    for (const check of checks) {
        const found = await check.run(data, context);
        for (const issue of found) issues.push({ ...issue, check: issue.check || check.name });
    }
    return issues;
}
