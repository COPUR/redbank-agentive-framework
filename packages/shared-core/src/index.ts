import { z } from 'zod';

export const AccountSchema = z.object({
    accountId: z.string(),
    balance: z.number()
});

export const CardAuthorizationSchema = z.object({
    cardId: z.string(),
    amount: z.number()
});

export const logger = {
    info: (msg: string) => console.log(`[INFO] ${msg}`),
    error: (msg: string) => console.error(`[ERROR] ${msg}`),
    warn: (msg: string) => console.warn(`[WARN] ${msg}`)
};

export { KafkaManager } from './kafka_client';
export { vLLMClient } from './llm_client';
export { HitlManager } from './hitl_manager';
export { SemanticCache } from './semantic_cache';
