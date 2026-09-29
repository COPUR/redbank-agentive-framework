import { toVectorLiteral, type SqlExecutor } from '../adapters/cache/pgvector_cache_store';
import type { Logger } from '../logger';
import type { EmbeddingProvider } from '../ports/embeddings';
import type { DomainId } from '../schema/domains';
import { GlossaryTermSchema, type GlossaryTerm } from './ubiquitous_language';
import { VocabularyIndexBase, type IndexReport, type VocabularyDocument } from './vocabulary_index';

interface Row {
    term_key: string;
    text_hash: string;
    document: string;
    payload: unknown;
    embedding?: string | number[];
    similarity?: string | number;
}

export interface PgVectorVocabularyIndexOptions {
    /** Must match the `vector(N)` column (`VLLM_EMBEDDING_DIMENSIONS`). */
    dimensions: number;
    table?: string;
    logger?: Logger;
}

/**
 * `VocabularyIndex` on PostgreSQL + pgvector (`data/migrations/005_domain_vocabulary_embeddings.sql`).
 *
 * Every worker of a domain shares one index: indexing is an upsert keyed by
 * (domain, term key) with the document fingerprint, so a term is embedded once
 * however many workers call `index()`. Semantic candidates come from the HNSW
 * cosine index (`embedding <=> query`); the lexical ranking is computed in the
 * process over the domain's rows, which are few.
 */
export class PgVectorVocabularyIndex extends VocabularyIndexBase {
    readonly name = 'pgvector-vocabulary-index';
    private readonly table: string;

    constructor(
        private readonly sql: SqlExecutor,
        embeddings: EmbeddingProvider,
        private readonly options: PgVectorVocabularyIndexOptions
    ) {
        super(embeddings);
        this.table = options.table ?? 'domain_vocabulary_embeddings';
        if (!/^[a-z_][a-z0-9_.]*$/i.test(this.table)) throw new Error(`Unsafe vocabulary table name '${this.table}'`);
        if (embeddings.dimensions !== options.dimensions) {
            throw new Error(`Embedding provider '${embeddings.name}' produces ${embeddings.dimensions} dimensions but the vocabulary index column is vector(${options.dimensions})`);
        }
    }

    /** DDL equivalent to the migration, for documentation and tests. */
    ddl(): string {
        return [
            'CREATE EXTENSION IF NOT EXISTS vector;',
            `CREATE TABLE IF NOT EXISTS ${this.table} (`,
            '    domain      TEXT         NOT NULL,',
            '    term_key    TEXT         NOT NULL,',
            '    text_hash   TEXT         NOT NULL,',
            '    document    TEXT         NOT NULL,',
            '    payload     JSONB        NOT NULL,',
            `    embedding   vector(${this.options.dimensions}) NOT NULL,`,
            '    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),',
            '    PRIMARY KEY (domain, term_key)',
            ');',
            `CREATE INDEX IF NOT EXISTS ${this.table.replace(/\W/g, '_')}_embedding_idx ON ${this.table} USING hnsw (embedding vector_cosine_ops);`
        ].join('\n');
    }

    async index(domain: DomainId, terms: GlossaryTerm[]): Promise<IndexReport> {
        const existing = new Map<string, VocabularyDocument>();
        const { rows } = await this.sql<Row>(`SELECT term_key, text_hash, document, payload FROM ${this.table} WHERE domain = $1`, [domain]);
        for (const row of rows) {
            // The stored embedding is not loaded: an unchanged fingerprint means it is reused where it is.
            existing.set(row.term_key, { key: row.term_key, term: toTerm(row.payload), text: row.document, fingerprint: row.text_hash, embedding: [] });
        }
        const { documents, report } = await this.reconcile(terms, existing);
        for (const document of documents) {
            const previous = existing.get(document.key);
            if (previous && previous.fingerprint === document.fingerprint) continue;
            await this.sql(
                `INSERT INTO ${this.table} (domain, term_key, text_hash, document, payload, embedding, updated_at)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6::vector, now())
                 ON CONFLICT (domain, term_key)
                 DO UPDATE SET text_hash = EXCLUDED.text_hash, document = EXCLUDED.document, payload = EXCLUDED.payload, embedding = EXCLUDED.embedding, updated_at = now()`,
                [domain, document.key, document.fingerprint, document.text, JSON.stringify(document.term), toVectorLiteral(document.embedding)]
            );
        }
        const keep = new Set(documents.map((document) => document.key));
        const departed = Array.from(existing.keys()).filter((key) => !keep.has(key));
        if (departed.length > 0) await this.sql(`DELETE FROM ${this.table} WHERE domain = $1 AND term_key = ANY($2::text[])`, [domain, departed]);
        if (report.embedded > 0 || report.removed > 0) this.options.logger?.info(`[Vocabulary] ${domain}: ${report.embedded} term(s) embedded, ${report.reused} reused, ${report.removed} removed (${this.name})`);
        return report;
    }

    async size(domain: DomainId): Promise<number> {
        const { rows } = await this.sql<{ count: string | number }>(`SELECT count(*) AS count FROM ${this.table} WHERE domain = $1`, [domain]);
        return Number(rows[0]?.count ?? 0);
    }

    protected async documents(domain: DomainId): Promise<VocabularyDocument[]> {
        const { rows } = await this.sql<Row>(`SELECT term_key, text_hash, document, payload FROM ${this.table} WHERE domain = $1`, [domain]);
        return rows.map((row) => ({ key: row.term_key, term: toTerm(row.payload), text: row.document, fingerprint: row.text_hash, embedding: [] }));
    }

    protected async semanticCandidates(domain: DomainId, embedding: number[], limit: number): Promise<Array<{ document: VocabularyDocument; similarity: number }>> {
        const { rows } = await this.sql<Row>(
            `SELECT term_key, text_hash, document, payload, 1 - (embedding <=> $2::vector) AS similarity
               FROM ${this.table}
              WHERE domain = $1
              ORDER BY embedding <=> $2::vector
              LIMIT $3`,
            [domain, toVectorLiteral(embedding), limit]
        );
        return rows.map((row) => ({ document: { key: row.term_key, term: toTerm(row.payload), text: row.document, fingerprint: row.text_hash, embedding: [] }, similarity: Number(row.similarity ?? 0) }));
    }
}

function toTerm(payload: unknown): GlossaryTerm {
    return GlossaryTermSchema.parse(typeof payload === 'string' ? JSON.parse(payload) : payload);
}
