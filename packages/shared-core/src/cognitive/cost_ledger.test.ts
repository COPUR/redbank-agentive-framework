import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CostLedger } from './cost_ledger';

describe('CostLedger', () => {
    it('prices per 1K tokens per tier and aggregates by agent and tier', () => {
        const ledger = new CostLedger({ guard: 0.05, slm: 0.05, llm: 0.4, vision: 0.4, cloud: 3 });
        const usage = (total: number) => ({ promptTokens: total / 2, completionTokens: total / 2, totalTokens: total, estimated: false });

        const a = ledger.record({ agentId: 'agent2', tier: 'slm', model: 'small', purpose: 'Extract', usage: usage(200) });
        const b = ledger.record({ agentId: 'agent2', tier: 'llm', model: 'big', purpose: 'Reason', usage: usage(500) });
        const c = ledger.record({ agentId: 'agent4', tier: 'llm', model: 'big', purpose: 'Decide', usage: usage(1000) });

        const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`);
        close(a.costUsd, 0.01);
        close(b.costUsd, 0.2);
        close(c.costUsd, 0.4);

        const totals = ledger.totals();
        assert.equal(totals.calls, 3);
        close(totals.totalUsd, 0.61);
        close(totals.byAgent.agent2, 0.21);
        close(totals.byAgent.agent4, 0.4);
        close(totals.byTier.slm, 0.01);
        assert.equal(totals.tokens.prompt, 850);
    });

    it('tracks cache hits as avoided spend', () => {
        const ledger = new CostLedger({ guard: 0, slm: 0, llm: 0.4, vision: 0.4, cloud: 3 });
        ledger.recordCacheHit({ agentId: 'a', tier: 'llm', savedUsd: 0.2 });
        ledger.recordCacheHit({ agentId: 'a', tier: 'llm', savedUsd: 0.1 });
        const totals = ledger.totals();
        assert.equal(totals.cacheHits, 2);
        assert.ok(Math.abs(totals.savedUsd - 0.3) < 1e-9);
        assert.equal(totals.calls, 0);
    });
});
