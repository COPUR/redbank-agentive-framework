import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CacheError } from '../../errors';
import type { CacheEntry } from '../../ports/cache';
import { parseVectorLiteral, PgVectorCacheStore, toVectorLiteral, type SqlExecutor } from './pgvector_cache_store';

function fakeSql(rows: unknown[] = []) {
    const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const executor: SqlExecutor = async <Row,>(sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: rows as Row[] };
    };
    return { calls, executor };
}

const entry: CacheEntry = {
    id: '00000000-0000-4000-8000-000000000001',
    namespace: 'agent1:DomainInference:llm',
    promptHash: 'abc',
    embedding: [0.1, 0.2, 0.3, 0.4],
    response: { inferredDomain: 'Consumer Account Service' },
    model: 'big-70b',
    costUsd: 0.2,
    createdAt: '2026-09-28T10:00:00.000Z'
};

describe('PgVectorCacheStore', () => {
    it('upserts entries with a pgvector literal and JSONB response', async () => {
        const { calls, executor } = fakeSql();
        const store = new PgVectorCacheStore(executor, { dimensions: 4 });

        await store.put(entry);

        assert.equal(calls.length, 2, 'freeze check, then the upsert');
        assert.match(calls[0].sql, /SELECT 1 FROM memory_freezes WHERE agent_id = \$1/);
        assert.deepEqual(calls[0].params, ['agent1']);
        assert.match(calls[1].sql, /INSERT INTO semantic_cache/);
        assert.match(calls[1].sql, /ON CONFLICT \(namespace, prompt_hash\)/);
        assert.equal(calls[1].params?.[3], '[0.1,0.2,0.3,0.4]');
        assert.equal(calls[1].params?.[4], JSON.stringify(entry.response));
    });

    it('refuses writes for an agent whose memory the kill switch froze, and can skip the check', async () => {
        const frozen: SqlExecutor = async <Row,>(sql: string) => ({ rows: (/memory_freezes/.test(sql) ? [{ '?column?': 1 }] : []) as Row[] });
        const store = new PgVectorCacheStore(frozen, { dimensions: 4 });
        await assert.rejects(store.put(entry), (error: unknown) => error instanceof CacheError && /frozen by the kill switch/.test(error.message));
        assert.equal(await store.isFrozen('agent1:x'), true);
        const unchecked = new PgVectorCacheStore(frozen, { dimensions: 4, freezeTable: null });
        await unchecked.put(entry);
        assert.throws(() => new PgVectorCacheStore(frozen, { dimensions: 4, freezeTable: 'bad table;' }), CacheError);
    });

    it('queries by namespace and cosine similarity threshold, mapping rows back to entries', async () => {
        const { calls, executor } = fakeSql([
            {
                id: entry.id,
                namespace: entry.namespace,
                prompt_hash: 'other',
                embedding: '[0.1,0.2,0.3,0.4]',
                response: entry.response,
                model: 'big-70b',
                cost_usd: '0.2',
                created_at: new Date('2026-09-28T10:00:00Z'),
                similarity: '0.97'
            }
        ]);
        const store = new PgVectorCacheStore(executor, { dimensions: 4 });

        const results = await store.findSimilar(entry.namespace, [0.1, 0.2, 0.3, 0.4], 0.95, 3);

        assert.equal(results.length, 1);
        assert.equal(results[0].similarity, 0.97);
        assert.deepEqual(results[0].entry.embedding, [0.1, 0.2, 0.3, 0.4]);
        assert.equal(results[0].entry.costUsd, 0.2);
        assert.equal(results[0].entry.createdAt, '2026-09-28T10:00:00.000Z');
        assert.match(calls[0].sql, /embedding <=> \$2::vector/);
        assert.deepEqual(calls[0].params, [entry.namespace, '[0.1,0.2,0.3,0.4]', 0.95, 3]);
    });

    it('rejects embeddings of the wrong dimension before hitting the database', async () => {
        const { calls, executor } = fakeSql();
        const store = new PgVectorCacheStore(executor, { dimensions: 8 });
        await assert.rejects(store.put(entry), CacheError);
        assert.equal(calls.length, 0);
    });

    it('wraps driver failures in CacheError and validates the table name', async () => {
        const failing: SqlExecutor = async () => {
            throw new Error('connection refused');
        };
        const store = new PgVectorCacheStore(failing, { dimensions: 4 });
        await assert.rejects(store.getExact('ns', 'hash'), (error: unknown) => error instanceof CacheError && /connection refused/.test(error.message));
        assert.throws(() => new PgVectorCacheStore(failing, { dimensions: 4, table: 'x; DROP TABLE y' }), CacheError);
    });

    it('round-trips vector literals and publishes matching DDL', () => {
        assert.deepEqual(parseVectorLiteral(toVectorLiteral([1, -2.5, 0])), [1, -2.5, 0]);
        const ddl = new PgVectorCacheStore(fakeSql().executor, { dimensions: 256 }).ddl();
        assert.match(ddl, /vector\(256\)/);
        assert.match(ddl, /hnsw \(embedding vector_cosine_ops\)/);
    });
});
