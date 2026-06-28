import { logger } from './index';

export class SemanticCache {
    // Simulates a pgvector cache
    private static cache: Map<string, any> = new Map();

    /**
     * Checks if a semantically identical prompt exists in the vector database.
     * Prevents waking the GPU for identical workloads.
     */
    public static async check(promptHash: string): Promise<any | null> {
        logger.info(`[Semantic Cache] Checking pgvector for intent match: ${promptHash}...`);
        if (this.cache.has(promptHash)) {
            logger.info(`[Semantic Cache] Cache Hit! Bypassing GPU. Saving $0.2000.`);
            return this.cache.get(promptHash);
        }
        logger.info(`[Semantic Cache] Cache Miss. Waking inference engine.`);
        return null;
    }

    public static async store(promptHash: string, response: any): Promise<void> {
        this.cache.set(promptHash, response);
    }
}
