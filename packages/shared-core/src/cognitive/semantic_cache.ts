import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from '../logger';
import type { CacheEntry, SemanticCacheStore } from '../ports/cache';
import type { EmbeddingProvider } from '../ports/embeddings';

export interface SemanticCacheOptions {
    /** Cosine similarity at or above which two prompts count as the same intent. */
    similarityThreshold: number;
    /** Entries older than this are treated as misses and evicted. Default: 7 days. */
    maxAgeMs?: number;
    logger?: Logger;
    now?: () => Date;
}

/**
 * Result of a lookup. `promptHash` and (when it had to be computed) `embedding`
 * always describe the prompt that was *looked up*, never the matched entry, so
 * that a caller can store a fresh answer under the right key after a stale hit.
 */
export type CacheLookup =
    | { hit: true; entry: CacheEntry; similarity: number; exact: boolean; promptHash: string; embedding?: number[] }
    | { hit: false; promptHash: string; embedding?: number[] };

export interface RememberMeta {
    model: string;
    costUsd: number;
    /** Reuse the hash/embedding computed during `lookup()` to avoid embedding twice. */
    promptHash?: string;
    embedding?: number[];
}

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Semantic cache in front of the inference engine.
 *
 * Lookup order: exact SHA-256 match on the normalised prompt (cheap), then a
 * nearest-neighbour search over embeddings within the namespace. Namespaces
 * are `${agentId}:${schemaName}:${tier}:${contractHash}`, so a response cached
 * for one output contract is never served for another, however similar the
 * prompt text. Entries expire after `maxAgeMs`.
 */
export class SemanticCache {
    private readonly maxAgeMs: number;

    constructor(
        readonly store: SemanticCacheStore,
        readonly embeddings: EmbeddingProvider,
        private readonly options: SemanticCacheOptions
    ) {
        this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    }

    get similarityThreshold(): number {
        return this.options.similarityThreshold;
    }

    static normalise(text: string): string {
        return text.replace(/\s+/g, ' ').trim();
    }

    static hashPrompt(namespace: string, text: string): string {
        return createHash('sha256').update(namespace).update('\u0000').update(SemanticCache.normalise(text)).digest('hex');
    }

    /**
     * Exact match first (SHA-256 of the normalised prompt), then approximate
     * (embedding similarity) unless `exactOnly` is set: control decisions such as
     * compliance verdicts must never be reused for a *similar* input.
     */
    async lookup(namespace: string, prompt: string, options: { exactOnly?: boolean } = {}): Promise<CacheLookup> {
        const promptHash = SemanticCache.hashPrompt(namespace, prompt);
        this.options.logger?.debug(`[Semantic Cache] Checking ${this.store.name} for intent match`, {
            namespace,
            promptHash: promptHash.slice(0, 12)
        });

        const exact = await this.store.getExact(namespace, promptHash);
        if (exact && !(await this.evictIfExpired(exact))) {
            this.options.logger?.info('[Semantic Cache] Exact intent match. Bypassing GPU.', { namespace });
            return { hit: true, entry: exact, similarity: 1, exact: true, promptHash };
        }
        if (options.exactOnly) {
            this.options.logger?.info('[Semantic Cache] No exact match (similarity reuse disabled for this contract). Waking inference engine.', { namespace });
            return { hit: false, promptHash };
        }

        const embedding = await this.embeddings.embed(SemanticCache.normalise(prompt));
        const similar = await this.store.findSimilar(namespace, embedding, this.options.similarityThreshold, 3);
        for (const candidate of similar) {
            if (await this.evictIfExpired(candidate.entry)) continue;
            this.options.logger?.info(
                `[Semantic Cache] Semantic intent match (similarity ${candidate.similarity.toFixed(3)} ≥ ${this.options.similarityThreshold}). Bypassing GPU.`,
                { namespace }
            );
            return { hit: true, entry: candidate.entry, similarity: candidate.similarity, exact: false, promptHash, embedding };
        }

        this.options.logger?.info('[Semantic Cache] Cache miss. Waking inference engine.', { namespace });
        return { hit: false, promptHash, embedding };
    }

    /** Drops an entry that no longer satisfies its contract (called after a failed re-validation). */
    async evict(entry: CacheEntry): Promise<void> {
        await this.store.remove(entry.namespace, entry.promptHash);
    }

    async remember(namespace: string, prompt: string, response: unknown, meta: RememberMeta): Promise<CacheEntry> {
        const promptHash = meta.promptHash ?? SemanticCache.hashPrompt(namespace, prompt);
        const embedding = meta.embedding ?? (await this.embeddings.embed(SemanticCache.normalise(prompt)));
        const entry: CacheEntry = {
            id: randomUUID(),
            namespace,
            promptHash,
            embedding,
            response,
            model: meta.model,
            costUsd: meta.costUsd,
            createdAt: (this.options.now?.() ?? new Date()).toISOString()
        };
        await this.store.put(entry);
        return entry;
    }

    private async evictIfExpired(entry: CacheEntry): Promise<boolean> {
        const age = (this.options.now?.() ?? new Date()).getTime() - Date.parse(entry.createdAt);
        if (Number.isFinite(age) && age <= this.maxAgeMs) return false;
        this.options.logger?.debug('[Semantic Cache] Evicting expired entry', { namespace: entry.namespace });
        await this.store.remove(entry.namespace, entry.promptHash);
        return true;
    }
}
