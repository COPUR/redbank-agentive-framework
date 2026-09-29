import type { EmbeddingProvider } from '../../ports/embeddings';

/**
 * Offline, deterministic embedding via feature hashing of word uni- and bigrams.
 *
 * It is NOT a semantic model: it captures lexical overlap, so near-duplicate
 * prompts (the typical "same intent, slightly different wording" cache case)
 * score high while unrelated prompts score low. Good enough for mock mode,
 * tests and as a fallback when no embedding model is configured; live
 * deployments should configure `VLLM_MODEL_EMBEDDING`.
 */
export class HashingEmbeddingProvider implements EmbeddingProvider {
    readonly name = 'hashing-embeddings';

    constructor(readonly dimensions: number = 256) {
        if (dimensions < 16) throw new Error('HashingEmbeddingProvider needs at least 16 dimensions');
    }

    async embed(text: string): Promise<number[]> {
        const vector = new Array<number>(this.dimensions).fill(0);
        const tokens = tokenize(text);
        const features = [...tokens];
        for (let i = 0; i < tokens.length - 1; i += 1) {
            features.push(`${tokens[i]}_${tokens[i + 1]}`);
        }
        for (const feature of features) {
            const hash = fnv1a(feature);
            const index = hash % this.dimensions;
            // Use one bit of the hash as the sign to keep the expected dot product of unrelated texts near zero.
            const sign = (hash >>> 31) & 1 ? -1 : 1;
            vector[index] += sign;
        }
        return normalise(vector);
    }
}

export function tokenize(text: string): string[] {
    return text
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter((token) => token.length > 1);
}

/** 32-bit FNV-1a hash. */
export function fnv1a(input: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

function normalise(vector: number[]): number[] {
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (norm === 0) return vector;
    return vector.map((value) => value / norm);
}
