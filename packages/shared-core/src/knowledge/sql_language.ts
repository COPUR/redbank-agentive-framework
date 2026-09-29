import type { SqlExecutor } from '../adapters/cache/pgvector_cache_store';
import type { Logger } from '../logger';
import type { DomainId } from '../schema/domains';
import { byTerm, catalogueGlossary, GlossaryTermSchema, mergeTerm, normaliseTerm, type GlossaryTerm, type LearnReport, type TermQuery, type UbiquitousLanguage } from './ubiquitous_language';

interface GlossaryRow {
    term: string;
    definition: string;
    domain: DomainId;
    bounded_context: string | null;
    kind: GlossaryTerm['kind'];
    aliases: string[] | string;
    source: GlossaryTerm['source'];
    confidence: string | number;
    learned_at: string | Date;
}

/**
 * `UbiquitousLanguage` on PostgreSQL (data/migrations/004_domain_glossary.sql).
 * The catalogue vocabulary is inserted on first use so every worker of a domain
 * reads and grows the same glossary. Rows are keyed by (domain, normalised term,
 * bounded context); the merge rule is the same as in memory (a higher-ranked
 * source wins, aliases accumulate).
 */
export class SqlUbiquitousLanguage implements UbiquitousLanguage {
    readonly name = 'sql-language';

    private readonly table: string;
    private seeded: Promise<void> | undefined;

    constructor(
        private readonly sql: SqlExecutor,
        private readonly options: { table?: string; logger?: Logger; seed?: GlossaryTerm[] } = {}
    ) {
        this.table = options.table ?? 'domain_glossary';
        if (!/^[a-z_][a-z0-9_.]*$/i.test(this.table)) throw new Error(`Unsafe glossary table name '${this.table}'`);
    }

    async terms(domain: DomainId, query: TermQuery = {}): Promise<GlossaryTerm[]> {
        await this.ensureSeeded();
        const { rows } = await this.sql<GlossaryRow>(
            `SELECT term, definition, domain, bounded_context, kind, aliases, source, confidence, learned_at
               FROM ${this.table}
              WHERE domain = $1 AND confidence >= $2
                AND ($3::text IS NULL OR bounded_context IS NULL OR lower(bounded_context) = lower($3::text))`,
            [domain, query.minConfidence ?? 0, query.boundedContext ?? null]
        );
        return rows
            .map(toTerm)
            .filter((term) => !query.sources || query.sources.includes(term.source))
            .sort(byTerm);
    }

    async learn(terms: GlossaryTerm[]): Promise<LearnReport> {
        await this.ensureSeeded();
        const report: LearnReport = { added: 0, updated: 0 };
        for (const raw of terms) {
            const term = GlossaryTermSchema.parse(raw);
            const { rows } = await this.sql<GlossaryRow>(
                `SELECT term, definition, domain, bounded_context, kind, aliases, source, confidence, learned_at
                   FROM ${this.table}
                  WHERE domain = $1 AND term_key = $2 AND coalesce(bounded_context, '') = $3`,
                [term.domain, normaliseTerm(term.term), term.boundedContext ?? '']
            );
            const existing = rows[0] ? toTerm(rows[0]) : undefined;
            const next = existing ? mergeTerm(existing, term) : term;
            if (existing && JSON.stringify(existing) === JSON.stringify(next)) continue;
            await this.sql(
                `INSERT INTO ${this.table} (domain, term_key, bounded_context, term, definition, kind, aliases, source, confidence, learned_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
                 ON CONFLICT (domain, term_key, bounded_context_key)
                 DO UPDATE SET term = EXCLUDED.term, definition = EXCLUDED.definition, kind = EXCLUDED.kind, aliases = EXCLUDED.aliases,
                               source = EXCLUDED.source, confidence = EXCLUDED.confidence, learned_at = EXCLUDED.learned_at`,
                [next.domain, normaliseTerm(next.term), next.boundedContext ?? null, next.term, next.definition, next.kind, JSON.stringify(next.aliases), next.source, next.confidence, next.learnedAt]
            );
            if (existing) report.updated += 1;
            else report.added += 1;
        }
        return report;
    }

    /** Inserts the catalogue vocabulary once per process (idempotent: existing rows win). */
    private ensureSeeded(): Promise<void> {
        if (!this.seeded) {
            this.seeded = (async () => {
                const seed = this.options.seed ?? catalogueGlossary();
                for (const term of seed) {
                    await this.sql(
                        `INSERT INTO ${this.table} (domain, term_key, bounded_context, term, definition, kind, aliases, source, confidence, learned_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
                         ON CONFLICT (domain, term_key, bounded_context_key) DO NOTHING`,
                        [term.domain, normaliseTerm(term.term), term.boundedContext ?? null, term.term, term.definition, term.kind, JSON.stringify(term.aliases), term.source, term.confidence, term.learnedAt]
                    );
                }
                this.options.logger?.info(`[Language] catalogue vocabulary present in ${this.table} (${seed.length} term(s))`);
            })().catch((error) => {
                this.seeded = undefined;
                throw error;
            });
        }
        return this.seeded;
    }
}

function toTerm(row: GlossaryRow): GlossaryTerm {
    return GlossaryTermSchema.parse({
        term: row.term,
        definition: row.definition,
        domain: row.domain,
        boundedContext: row.bounded_context ?? undefined,
        kind: row.kind,
        aliases: typeof row.aliases === 'string' ? JSON.parse(row.aliases) : row.aliases,
        source: row.source,
        confidence: Number(row.confidence),
        learnedAt: row.learned_at instanceof Date ? row.learned_at.toISOString() : String(row.learned_at)
    });
}
