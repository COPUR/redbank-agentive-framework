import { cosineSimilarity, type EmbeddingProvider } from '../../ports/embeddings';
import { citationOf, normaliseCitation, SEED_REGULATORY_RULES, type CorpusQuery, type RegulatoryCorpus, type RegulatoryRule, type RetrievedRule } from '../../ports/regulatory';

/**
 * In-process regulatory corpus: rules embedded once with the runtime's embedding
 * provider (lexical hashing in mock mode), ranked by cosine similarity, with
 * violation-code matches forced to the top. Mock mode and tests.
 */
export class InMemoryRegulatoryCorpus implements RegulatoryCorpus {
    readonly name = 'in-memory-corpus';

    private embedded: Promise<Array<{ rule: RegulatoryRule; embedding: number[] }>> | undefined;

    constructor(
        private readonly embeddings: EmbeddingProvider,
        private readonly rules: RegulatoryRule[] = SEED_REGULATORY_RULES
    ) {}

    async search(query: string, options: CorpusQuery = {}): Promise<RetrievedRule[]> {
        const limit = options.limit ?? 6;
        const forced = new Set(options.violationCodes ?? []);
        const entries = await this.index();
        const queryEmbedding = await this.embeddings.embed(query);
        const scored = entries.map(({ rule, embedding }) => ({
            ...rule,
            score: rule.violationCode && forced.has(rule.violationCode) ? 1 : cosineSimilarity(queryEmbedding, embedding)
        }));
        return scored
            .filter((rule) => rule.score >= (options.minScore ?? 0) || (rule.violationCode !== undefined && forced.has(rule.violationCode)))
            .sort((a, b) => b.score - a.score || citationOf(a).localeCompare(citationOf(b)))
            .slice(0, Math.max(limit, forced.size));
    }

    async resolve(citation: string): Promise<RegulatoryRule | undefined> {
        return resolveCitation(this.rules, citation);
    }

    async list(): Promise<RegulatoryRule[]> {
        return [...this.rules];
    }

    private index(): Promise<Array<{ rule: RegulatoryRule; embedding: number[] }>> {
        if (!this.embedded) {
            this.embedded = Promise.all(this.rules.map(async (rule) => ({ rule, embedding: await this.embeddings.embed(ruleText(rule)) })));
        }
        return this.embedded;
    }
}

/** The text a rule is embedded and searched by. */
export function ruleText(rule: RegulatoryRule): string {
    return `${rule.regulator} ${rule.framework} ${rule.ruleRef}: ${rule.title}. ${rule.body}${rule.violationCode ? ` (${rule.violationCode})` : ''}`;
}

/** `PCI-DSS v4 Req 1.2`, `Req 1.2`, `PCI-DSS Requirement 1.2` and a violation code all resolve. */
export function resolveCitation(rules: RegulatoryRule[], citation: string): RegulatoryRule | undefined {
    const wanted = normaliseCitation(citation).replace(/\brequirement\b/g, 'req');
    if (!wanted) return undefined;
    return rules.find((rule) => {
        const full = normaliseCitation(citationOf(rule));
        const ref = normaliseCitation(rule.ruleRef);
        return (
            full === wanted ||
            ref === wanted ||
            wanted.endsWith(` ${ref}`) ||
            (rule.violationCode !== undefined && rule.violationCode.toLowerCase() === citation.trim().toLowerCase())
        );
    });
}
