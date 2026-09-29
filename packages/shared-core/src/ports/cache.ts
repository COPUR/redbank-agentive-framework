/**
 * Port: storage behind the semantic cache.
 *
 * Adapters:
 *   - `InMemoryCacheStore`  process-local (mock mode, tests)
 *   - `PgVectorCacheStore`  PostgreSQL + pgvector via an injected SQL executor (live mode)
 */
export interface CacheEntry {
    /** Stable identifier (UUID). */
    id: string;
    /** Isolates intents: `${agentId}:${schemaName}:${tier}`. A hit never crosses namespaces. */
    namespace: string;
    /** SHA-256 of the normalised prompt text, for the exact-match fast path. */
    promptHash: string;
    embedding: number[];
    /** The validated response object that was produced for this prompt. */
    response: unknown;
    model: string;
    /** What the original inference cost, so cache hits can report savings. */
    costUsd: number;
    createdAt: string;
}

export interface SimilarEntry {
    entry: CacheEntry;
    similarity: number;
}

export interface SemanticCacheStore {
    readonly name: string;
    getExact(namespace: string, promptHash: string): Promise<CacheEntry | null>;
    findSimilar(namespace: string, embedding: number[], minSimilarity: number, limit?: number): Promise<SimilarEntry[]>;
    put(entry: CacheEntry): Promise<void>;
    /** Removes one entry (used to evict stale or expired hits). No-op when absent. */
    remove(namespace: string, promptHash: string): Promise<void>;
    clear(namespace?: string): Promise<void>;
}
