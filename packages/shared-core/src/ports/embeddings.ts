/**
 * Port: text embeddings used by the semantic cache.
 *
 * Adapters:
 *   - `HashingEmbeddingProvider`          offline, deterministic feature hashing (mock mode)
 *   - `OpenAiCompatibleEmbeddingProvider` `/v1/embeddings` on the inference endpoint (live mode)
 */
export interface EmbeddingProvider {
    readonly name: string;
    readonly dimensions: number;
    embed(text: string): Promise<number[]>;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
    if (a.length !== b.length) {
        throw new Error(`Cannot compare embeddings of different dimensions (${a.length} vs ${b.length})`);
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
