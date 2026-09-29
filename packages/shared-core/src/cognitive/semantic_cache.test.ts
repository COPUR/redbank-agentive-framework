import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InMemoryCacheStore } from '../adapters/cache/in_memory_cache_store';
import { HashingEmbeddingProvider } from '../adapters/embeddings/hashing_embeddings';
import { SemanticCache } from './semantic_cache';

function cache(threshold = 0.9) {
    return new SemanticCache(new InMemoryCacheStore(), new HashingEmbeddingProvider(256), { similarityThreshold: threshold });
}

describe('SemanticCache', () => {
    it('misses on an empty store and returns the hash/embedding to reuse', async () => {
        const c = cache();
        const lookup = await c.lookup('ns', 'Extract database topologies for the account service');
        assert.equal(lookup.hit, false);
        if (!lookup.hit) {
            assert.equal(lookup.promptHash.length, 64);
            assert.equal(lookup.embedding?.length, 256);
        }
    });

    it('reuses only identical prompts when similarity reuse is disabled for a contract', async () => {
        const c = cache(0.5);
        await c.remember('ns', 'Assess design LLD-1 with facts {"hasFapi2":true}', { isValid: true }, { model: 'm', costUsd: 0.2 });
        const similar = await c.lookup('ns', 'Assess design LLD-1 with facts {"hasFapi2":false}', { exactOnly: true });
        assert.equal(similar.hit, false, 'one changed fact is a different decision');
        if (!similar.hit) assert.equal(similar.embedding, undefined, 'no embedding is computed for exact-only lookups');
        const same = await c.lookup('ns', 'Assess design LLD-1 with facts {"hasFapi2":true}', { exactOnly: true });
        assert.equal(same.hit, true);
        const approximate = await c.lookup('ns', 'Assess design LLD-1 with facts {"hasFapi2":false}');
        assert.equal(approximate.hit, true, 'the default lookup would have reused it');
    });

    it('hits exactly on whitespace-normalised identical prompts', async () => {
        const c = cache();
        await c.remember('ns', 'Extract database topologies', { ok: true }, { model: 'm', costUsd: 0.2 });
        const lookup = await c.lookup('ns', '  Extract   database topologies ');
        assert.equal(lookup.hit, true);
        if (lookup.hit) {
            assert.equal(lookup.exact, true);
            assert.equal(lookup.similarity, 1);
            assert.deepEqual(lookup.entry.response, { ok: true });
            assert.equal(lookup.entry.costUsd, 0.2);
        }
    });

    it('hits semantically on a near-duplicate prompt and misses on an unrelated one', async () => {
        const c = cache(0.8);
        const original = 'Extract the database topologies for the consumer account service and list the CDE tables';
        await c.remember('ns', original, { answer: 42 }, { model: 'm', costUsd: 0.1 });

        const near = await c.lookup('ns', 'Extract the database topologies for the consumer account service and list all CDE tables');
        assert.equal(near.hit, true);
        if (near.hit) {
            assert.equal(near.exact, false);
            assert.ok(near.similarity >= 0.8 && near.similarity < 1, `similarity was ${near.similarity}`);
        }

        const unrelated = await c.lookup('ns', 'Calculate the technical debt index for the Oracle monolith');
        assert.equal(unrelated.hit, false);
    });

    it('never crosses namespaces, even for identical text', async () => {
        const c = cache();
        await c.remember('agent1:SchemaA:llm', 'same prompt', { a: 1 }, { model: 'm', costUsd: 0 });
        const other = await c.lookup('agent1:SchemaB:llm', 'same prompt');
        assert.equal(other.hit, false);
    });

    it('reports the looked-up prompt hash on semantic hits and evicts stale entries on request', async () => {
        const store = new InMemoryCacheStore();
        const c = new SemanticCache(store, new HashingEmbeddingProvider(256), { similarityThreshold: 0.8 });
        const original = 'Extract the database topologies for the consumer account service and list the CDE tables';
        const entry = await c.remember('ns', original, { answer: 42 }, { model: 'm', costUsd: 0.1 });
        const near = await c.lookup('ns', 'Extract the database topologies for the consumer account service and list all CDE tables');
        assert.equal(near.hit, true);
        if (near.hit) {
            assert.notEqual(near.promptHash, entry.promptHash, 'the hash describes the looked-up prompt, not the matched entry');
            assert.ok(near.embedding, 'the query embedding is returned for reuse');
            await c.evict(near.entry);
        }
        assert.equal(store.size('ns'), 0);
    });

    it('expires entries older than maxAgeMs', async () => {
        let now = new Date('2026-09-28T10:00:00Z');
        const store = new InMemoryCacheStore();
        const c = new SemanticCache(store, new HashingEmbeddingProvider(64), { similarityThreshold: 0.9, maxAgeMs: 60_000, now: () => now });
        await c.remember('ns', 'prompt', { a: 1 }, { model: 'm', costUsd: 0 });
        assert.equal((await c.lookup('ns', 'prompt')).hit, true);
        now = new Date('2026-09-28T10:02:00Z');
        assert.equal((await c.lookup('ns', 'prompt')).hit, false);
        assert.equal(store.size('ns'), 0, 'expired entry evicted');
    });

    it('produces different hashes for different namespaces', () => {
        assert.notEqual(SemanticCache.hashPrompt('a', 'x'), SemanticCache.hashPrompt('b', 'x'));
        assert.equal(SemanticCache.hashPrompt('a', 'x  y'), SemanticCache.hashPrompt('a', 'x y'));
    });
});
