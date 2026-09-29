import { CacheError } from '../../errors';
import type { CacheEntry, SemanticCacheStore, SimilarEntry } from '../../ports/cache';

/**
 * Minimal SQL execution contract. Satisfied by `pg.Pool#query`, `postgres`,
 * a Prisma raw client, or a test double. Injecting it keeps `@redbank/shared-core`
 * free of a database driver dependency; the application that owns the
 * connection pool passes it to `createRuntime({ sqlExecutor })`.
 */
export type SqlExecutor = <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

export interface PgVectorCacheStoreOptions {
    /** Must match the `vector(N)` column. */
    dimensions: number;
    table?: string;
    /**
     * Table of agents whose memory the kill switch froze (data/migrations/003). When set,
     * writes for a frozen agent (namespace prefix) are refused; reads stay available for audit.
     */
    freezeTable?: string | null;
}

interface CacheRow {
    id: string;
    namespace: string;
    prompt_hash: string;
    embedding: string | number[];
    response: unknown;
    model: string;
    cost_usd: string | number;
    created_at: string | Date;
    similarity?: string | number;
}

/**
 * `SemanticCacheStore` on PostgreSQL + pgvector.
 *
 * Similarity search uses the cosine distance operator (`<=>`); an HNSW index on
 * the embedding column (see data/migrations/001_semantic_cache.sql) keeps it fast.
 */
export class PgVectorCacheStore implements SemanticCacheStore {
    readonly name = 'pgvector-cache';

    private readonly table: string;

    constructor(
        private readonly sql: SqlExecutor,
        private readonly options: PgVectorCacheStoreOptions
    ) {
        this.table = options.table ?? 'semantic_cache';
        this.freezeTable = options.freezeTable === undefined ? 'memory_freezes' : options.freezeTable;
        for (const table of [this.table, this.freezeTable]) {
            if (table && !/^[a-z_][a-z0-9_.]*$/i.test(table)) throw new CacheError(`Unsafe table name '${table}'`);
        }
    }

    private readonly freezeTable: string | null;

    /** True when the kill switch froze the agent that owns `namespace` (`<agentId>:…`). */
    async isFrozen(namespace: string): Promise<boolean> {
        if (!this.freezeTable) return false;
        const agentId = namespace.split(':')[0];
        const { rows } = await this.run(`SELECT 1 FROM ${this.freezeTable} WHERE agent_id = $1 LIMIT 1`, [agentId]);
        return rows.length > 0;
    }

    /** DDL that this adapter expects. Mirrors data/migrations/001_semantic_cache.sql. */
    ddl(): string {
        return [
            'CREATE EXTENSION IF NOT EXISTS vector;',
            `CREATE TABLE IF NOT EXISTS ${this.table} (`,
            '    id           UUID PRIMARY KEY,',
            '    namespace    TEXT        NOT NULL,',
            '    prompt_hash  TEXT        NOT NULL,',
            `    embedding    vector(${this.options.dimensions}) NOT NULL,`,
            '    response     JSONB       NOT NULL,',
            '    model        TEXT        NOT NULL,',
            '    cost_usd     NUMERIC(12,6) NOT NULL DEFAULT 0,',
            '    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),',
            '    UNIQUE (namespace, prompt_hash)',
            ');',
            `CREATE INDEX IF NOT EXISTS ${this.table}_embedding_idx ON ${this.table} USING hnsw (embedding vector_cosine_ops);`,
            `CREATE INDEX IF NOT EXISTS ${this.table}_namespace_idx ON ${this.table} (namespace);`
        ].join('\n');
    }

    async getExact(namespace: string, promptHash: string): Promise<CacheEntry | null> {
        const { rows } = await this.run<CacheRow>(
            `SELECT id, namespace, prompt_hash, embedding, response, model, cost_usd, created_at
               FROM ${this.table}
              WHERE namespace = $1 AND prompt_hash = $2
              LIMIT 1`,
            [namespace, promptHash]
        );
        return rows[0] ? toEntry(rows[0]) : null;
    }

    async findSimilar(namespace: string, embedding: number[], minSimilarity: number, limit = 1): Promise<SimilarEntry[]> {
        this.assertDimensions(embedding);
        const vector = toVectorLiteral(embedding);
        const { rows } = await this.run<CacheRow>(
            `SELECT id, namespace, prompt_hash, embedding, response, model, cost_usd, created_at,
                    1 - (embedding <=> $2::vector) AS similarity
               FROM ${this.table}
              WHERE namespace = $1
                AND 1 - (embedding <=> $2::vector) >= $3
              ORDER BY embedding <=> $2::vector
              LIMIT $4`,
            [namespace, vector, minSimilarity, limit]
        );
        return rows.map((row) => ({ entry: toEntry(row), similarity: Number(row.similarity ?? 0) }));
    }

    async put(entry: CacheEntry): Promise<void> {
        this.assertDimensions(entry.embedding);
        if (await this.isFrozen(entry.namespace)) {
            throw new CacheError(`Memory of ${entry.namespace.split(':')[0]} is frozen by the kill switch; writes are refused (audit-only)`);
        }
        await this.run(
            `INSERT INTO ${this.table} (id, namespace, prompt_hash, embedding, response, model, cost_usd, created_at)
             VALUES ($1, $2, $3, $4::vector, $5::jsonb, $6, $7, $8)
             ON CONFLICT (namespace, prompt_hash)
             DO UPDATE SET response = EXCLUDED.response, model = EXCLUDED.model, cost_usd = EXCLUDED.cost_usd`,
            [
                entry.id,
                entry.namespace,
                entry.promptHash,
                toVectorLiteral(entry.embedding),
                JSON.stringify(entry.response),
                entry.model,
                entry.costUsd,
                entry.createdAt
            ]
        );
    }

    async remove(namespace: string, promptHash: string): Promise<void> {
        await this.run(`DELETE FROM ${this.table} WHERE namespace = $1 AND prompt_hash = $2`, [namespace, promptHash]);
    }

    async clear(namespace?: string): Promise<void> {
        if (namespace === undefined) {
            await this.run(`DELETE FROM ${this.table}`);
        } else {
            await this.run(`DELETE FROM ${this.table} WHERE namespace = $1`, [namespace]);
        }
    }

    private assertDimensions(embedding: number[]): void {
        if (embedding.length !== this.options.dimensions) {
            throw new CacheError(`Embedding has ${embedding.length} dimensions; the store is configured for ${this.options.dimensions}`);
        }
    }

    private async run<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[] }> {
        try {
            return await this.sql<Row>(sql, params);
        } catch (error) {
            throw new CacheError(`pgvector query failed: ${error instanceof Error ? error.message : String(error)}`, error);
        }
    }
}

export function toVectorLiteral(embedding: number[]): string {
    return `[${embedding.map((value) => (Number.isFinite(value) ? value.toString() : '0')).join(',')}]`;
}

export function parseVectorLiteral(literal: string | number[]): number[] {
    if (Array.isArray(literal)) return literal;
    return literal
        .replace(/^\[|\]$/g, '')
        .split(',')
        .filter((piece) => piece.trim() !== '')
        .map(Number);
}

function toEntry(row: CacheRow): CacheEntry {
    return {
        id: row.id,
        namespace: row.namespace,
        promptHash: row.prompt_hash,
        embedding: parseVectorLiteral(row.embedding),
        response: typeof row.response === 'string' ? JSON.parse(row.response) : row.response,
        model: row.model,
        costUsd: Number(row.cost_usd),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
    };
}
