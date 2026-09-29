import type { Logger } from '../logger';
import { metrics } from '../metrics';
import type { ModelTier, TokenUsage } from '../ports/llm';

const inferenceCalls = metrics.counter('inference_calls_total', 'Inference calls priced by the FinOps ledger', ['agent', 'tier']);
const inferenceCost = metrics.counter('inference_cost_usd_total', 'Attributed inference cost in USD', ['agent', 'tier']);
const inferenceTokens = metrics.counter('inference_tokens_total', 'Tokens sent to and received from the inference engine', ['agent', 'tier', 'direction']);
const cacheHits = metrics.counter('semantic_cache_hits_total', 'Inference calls answered by the semantic cache', ['agent', 'tier']);
const cacheSavings = metrics.counter('semantic_cache_saved_usd_total', 'USD not spent thanks to the semantic cache', ['agent', 'tier']);

export interface CostRecord {
    agentId: string;
    tier: ModelTier;
    model: string;
    purpose: string;
    usage: TokenUsage;
    costUsd: number;
    at: string;
}

export interface CostTotals {
    calls: number;
    totalUsd: number;
    cacheHits: number;
    /** Money not spent because the semantic cache answered. */
    savedUsd: number;
    byAgent: Record<string, number>;
    byTier: Record<ModelTier, number>;
    tokens: { prompt: number; completion: number };
}

export interface CostLedgerOptions {
    /** Number of most recent records kept in memory for inspection. Totals are exact regardless. */
    retainRecords?: number;
}

/**
 * FinOps ledger: attributes an estimated USD cost to every inference and every
 * cache hit, per agent and per tier. Pricing comes from configuration and is an
 * *attribution* model (GPU amortisation expressed per 1K tokens), not a bill.
 * Totals are maintained incrementally so long-running processes stay O(1) per call.
 */
export class CostLedger {
    /** The most recent records (bounded); see `totals()` for exact aggregates. */
    readonly records: CostRecord[] = [];

    private readonly retain: number;
    private calls = 0;
    private totalUsd = 0;
    private cacheHits = 0;
    private savedUsd = 0;
    private promptTokens = 0;
    private completionTokens = 0;
    private readonly byAgent: Record<string, number> = {};
    private readonly byTier: Record<ModelTier, number> = { guard: 0, slm: 0, llm: 0, vision: 0, cloud: 0 };

    constructor(
        private readonly pricingPer1kUsd: Record<ModelTier, number>,
        private readonly logger?: Logger,
        options: CostLedgerOptions = {}
    ) {
        this.retain = options.retainRecords ?? 1_000;
    }

    priceFor(tier: ModelTier, usage: TokenUsage): number {
        return (usage.totalTokens / 1_000) * this.pricingPer1kUsd[tier];
    }

    record(input: { agentId: string; tier: ModelTier; model: string; purpose: string; usage: TokenUsage }): CostRecord {
        const costUsd = this.priceFor(input.tier, input.usage);
        const record: CostRecord = { ...input, costUsd, at: new Date().toISOString() };
        this.records.push(record);
        while (this.records.length > this.retain) this.records.shift();

        this.calls += 1;
        this.totalUsd += costUsd;
        this.byAgent[input.agentId] = (this.byAgent[input.agentId] ?? 0) + costUsd;
        this.byTier[input.tier] += costUsd;
        this.promptTokens += input.usage.promptTokens;
        this.completionTokens += input.usage.completionTokens;
        inferenceCalls.inc({ agent: input.agentId, tier: input.tier });
        inferenceCost.inc({ agent: input.agentId, tier: input.tier }, costUsd);
        inferenceTokens.inc({ agent: input.agentId, tier: input.tier, direction: 'prompt' }, input.usage.promptTokens);
        inferenceTokens.inc({ agent: input.agentId, tier: input.tier, direction: 'completion' }, input.usage.completionTokens);

        this.logger?.info(
            `[FinOps] Token Cost (${input.tier.toUpperCase()}): +$${costUsd.toFixed(4)} USD` +
                ` (${input.usage.totalTokens} tokens${input.usage.estimated ? ', estimated' : ''}). Session: $${this.totalUsd.toFixed(4)}`,
            { agent: input.agentId, purpose: input.purpose }
        );
        return record;
    }

    recordCacheHit(input: { agentId: string; tier: ModelTier; savedUsd: number }): void {
        this.cacheHits += 1;
        this.savedUsd += input.savedUsd;
        cacheHits.inc({ agent: input.agentId, tier: input.tier });
        cacheSavings.inc({ agent: input.agentId, tier: input.tier }, input.savedUsd);
        this.logger?.info(
            `[FinOps] Semantic cache hit. GPU bypassed, saved ≈ $${input.savedUsd.toFixed(4)} USD. Session savings: $${this.savedUsd.toFixed(4)}`,
            { agent: input.agentId, tier: input.tier }
        );
    }

    totals(): CostTotals {
        return {
            calls: this.calls,
            totalUsd: this.totalUsd,
            cacheHits: this.cacheHits,
            savedUsd: this.savedUsd,
            byAgent: { ...this.byAgent },
            byTier: { ...this.byTier },
            tokens: { prompt: this.promptTokens, completion: this.completionTokens }
        };
    }
}
