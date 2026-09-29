import { cosineSimilarity } from '../../ports/embeddings';
import type { CacheEntry, SemanticCacheStore, SimilarEntry } from '../../ports/cache';

export interface InMemoryCacheStoreOptions {
    /** Oldest entries are evicted per namespace beyond this size. */
    maxEntriesPerNamespace?: number;
}

/** Process-local `SemanticCacheStore`. Used in mock mode and as the fallback when no database is configured. */
export class InMemoryCacheStore implements SemanticCacheStore {
    readonly name = 'in-memory-cache';

    private readonly byNamespace = new Map<string, CacheEntry[]>();
    private readonly exact = new Map<string, CacheEntry>();
    private readonly maxEntries: number;

    constructor(options: InMemoryCacheStoreOptions = {}) {
        this.maxEntries = options.maxEntriesPerNamespace ?? 1_000;
    }

    async getExact(namespace: string, promptHash: string): Promise<CacheEntry | null> {
        return this.exact.get(exactKey(namespace, promptHash)) ?? null;
    }

    async findSimilar(namespace: string, embedding: number[], minSimilarity: number, limit = 1): Promise<SimilarEntry[]> {
        const entries = this.byNamespace.get(namespace) ?? [];
        const scored: SimilarEntry[] = [];
        for (const entry of entries) {
            if (entry.embedding.length !== embedding.length) continue;
            const similarity = cosineSimilarity(entry.embedding, embedding);
            if (similarity >= minSimilarity) scored.push({ entry, similarity });
        }
        scored.sort((a, b) => b.similarity - a.similarity);
        return scored.slice(0, limit);
    }

    async put(entry: CacheEntry): Promise<void> {
        const list = this.byNamespace.get(entry.namespace) ?? [];
        list.push(entry);
        while (list.length > this.maxEntries) {
            const evicted = list.shift();
            if (evicted) this.exact.delete(exactKey(evicted.namespace, evicted.promptHash));
        }
        this.byNamespace.set(entry.namespace, list);
        this.exact.set(exactKey(entry.namespace, entry.promptHash), entry);
    }

    async remove(namespace: string, promptHash: string): Promise<void> {
        const key = exactKey(namespace, promptHash);
        const entry = this.exact.get(key);
        if (!entry) return;
        this.exact.delete(key);
        const list = this.byNamespace.get(namespace);
        if (list) {
            const index = list.indexOf(entry);
            if (index !== -1) list.splice(index, 1);
        }
    }

    async clear(namespace?: string): Promise<void> {
        if (namespace === undefined) {
            this.byNamespace.clear();
            this.exact.clear();
            return;
        }
        for (const entry of this.byNamespace.get(namespace) ?? []) {
            this.exact.delete(exactKey(namespace, entry.promptHash));
        }
        this.byNamespace.delete(namespace);
    }

    /** Entries of one namespace (for tests and diagnostics). */
    entries(namespace: string): CacheEntry[] {
        return [...(this.byNamespace.get(namespace) ?? [])];
    }

    size(namespace?: string): number {
        if (namespace !== undefined) return this.byNamespace.get(namespace)?.length ?? 0;
        let total = 0;
        for (const list of this.byNamespace.values()) total += list.length;
        return total;
    }
}

function exactKey(namespace: string, promptHash: string): string {
    return `${namespace}\u0000${promptHash}`;
}
