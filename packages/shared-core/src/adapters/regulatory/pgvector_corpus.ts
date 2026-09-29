import type { Logger } from '../../logger';
import type { EmbeddingProvider } from '../../ports/embeddings';
import { citationOf, RegulatoryRuleSchema, type CorpusQuery, type RegulatoryCorpus, type RegulatoryRule, type RetrievedRule } from '../../ports/regulatory';
import { toVectorLiteral, type SqlExecutor } from '../cache/pgvector_cache_store';
import { resolveCitation, ruleText } from './in_memory_corpus';

interface RuleRow {
    id: string;
    regulator: string;
    framework: string;
    rule_ref: string;
    title: string;
    body: string;
    violation_code: string | null;
    source_url: string | null;
    score?: string | number;
}

/**
 * `RegulatoryCorpus` on PostgreSQL + pgvector (data/migrations/002_regulatory_corpus.sql).
 *
 * Retrieval by meaning uses the cosine operator on the rule embeddings; rules
 * whose `violation_code` is forced by the caller are unioned in with score 1.
 * `backfillEmbeddings()` is the "ingestion job" the migration refers to: rows
 * inserted by the seed have no embedding until it runs (or until the first
 * search in a process that opts in with `embedOnSearch`).
 */
export class PgVectorRegulatoryCorpus implements RegulatoryCorpus {
    readonly name = 'pgvector-corpus';

    private readonly table: string;
    private backfilled = false;

    constructor(
        private readonly sql: SqlExecutor,
        private readonly embeddings: EmbeddingProvider,
        private readonly options: { table?: string; logger?: Logger; embedOnSearch?: boolean } = {}
    ) {
        this.table = options.table ?? 'regulatory_rules';
        if (!/^[a-z_][a-z0-9_.]*$/i.test(this.table)) throw new Error(`Unsafe corpus table name '${this.table}'`);
    }

    async search(query: string, options: CorpusQuery = {}): Promise<RetrievedRule[]> {
        if (this.options.embedOnSearch !== false && !this.backfilled) {
            await this.backfillEmbeddings();
            this.backfilled = true;
        }
        const limit = options.limit ?? 6;
        const forced = options.violationCodes ?? [];
        const vector = toVectorLiteral(await this.embeddings.embed(query));
        const { rows } = await this.sql<RuleRow>(
            `SELECT id, regulator, framework, rule_ref, title, body, violation_code, source_url,
                    CASE WHEN violation_code = ANY($3::text[]) THEN 1 ELSE 1 - (embedding <=> $1::vector) END AS score
               FROM ${this.table}
              WHERE embedding IS NOT NULL OR violation_code = ANY($3::text[])
              ORDER BY score DESC, framework, rule_ref
              LIMIT $2`,
            [vector, Math.max(limit, forced.length), forced]
        );
        return rows
            .map((row) => ({ ...toRule(row), score: Number(row.score ?? 0) }))
            .filter((rule) => rule.score >= (options.minScore ?? 0) || (rule.violationCode !== undefined && forced.includes(rule.violationCode)));
    }

    async resolve(citation: string): Promise<RegulatoryRule | undefined> {
        return resolveCitation(await this.list(), citation);
    }

    async list(): Promise<RegulatoryRule[]> {
        const { rows } = await this.sql<RuleRow>(`SELECT id, regulator, framework, rule_ref, title, body, violation_code, source_url FROM ${this.table} ORDER BY framework, rule_ref`);
        return rows.map(toRule);
    }

    /** Embeds every rule that has no embedding yet. Returns the number of rows updated. */
    async backfillEmbeddings(): Promise<number> {
        const { rows } = await this.sql<RuleRow>(`SELECT id, regulator, framework, rule_ref, title, body, violation_code, source_url FROM ${this.table} WHERE embedding IS NULL`);
        for (const row of rows) {
            const embedding = await this.embeddings.embed(ruleText(toRule(row)));
            await this.sql(`UPDATE ${this.table} SET embedding = $2::vector WHERE id = $1`, [row.id, toVectorLiteral(embedding)]);
        }
        if (rows.length > 0) this.options.logger?.info(`[Corpus] embedded ${rows.length} regulatory rule(s) with ${this.embeddings.name}`);
        return rows.length;
    }
}

function toRule(row: RuleRow): RegulatoryRule {
    return RegulatoryRuleSchema.parse({
        regulator: row.regulator,
        framework: row.framework,
        ruleRef: row.rule_ref,
        title: row.title,
        body: row.body,
        violationCode: row.violation_code ?? undefined,
        sourceUrl: row.source_url ?? undefined
    });
}

export { citationOf };
