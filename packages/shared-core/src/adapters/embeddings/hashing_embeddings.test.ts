import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cosineSimilarity } from '../../ports/embeddings';
import { fnv1a, HashingEmbeddingProvider, tokenize } from './hashing_embeddings';

describe('HashingEmbeddingProvider', () => {
    const provider = new HashingEmbeddingProvider(128);

    it('is deterministic and unit-length', async () => {
        const a = await provider.embed('Extract database topologies for accounts');
        const b = await provider.embed('Extract database topologies for accounts');
        assert.deepEqual(a, b);
        const norm = Math.sqrt(a.reduce((sum, v) => sum + v * v, 0));
        assert.ok(Math.abs(norm - 1) < 1e-9);
        assert.equal(a.length, 128);
    });

    it('ranks lexically similar prompts above unrelated ones', async () => {
        const base = await provider.embed('Extract database topologies for the consumer account service');
        const near = await provider.embed('Extract the database topologies for the consumer account service');
        const far = await provider.embed('Approve the quarterly marketing budget for the retail branch network');
        const nearScore = cosineSimilarity(base, near);
        const farScore = cosineSimilarity(base, far);
        assert.ok(nearScore > 0.8, `near similarity ${nearScore}`);
        assert.ok(farScore < 0.4, `far similarity ${farScore}`);
        assert.ok(nearScore > farScore);
    });

    it('tokenises case-insensitively and hashes stably', () => {
        assert.deepEqual(tokenize('Hello, World! PAN-4111'), ['hello', 'world', 'pan', '4111']);
        assert.equal(fnv1a('redbank'), fnv1a('redbank'));
        assert.notEqual(fnv1a('redbank'), fnv1a('redbanks'));
    });

    it('refuses degenerate dimensionality', () => {
        assert.throws(() => new HashingEmbeddingProvider(4));
    });
});
