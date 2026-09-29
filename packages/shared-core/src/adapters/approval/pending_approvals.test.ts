import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApprovalTimeoutError } from '../../errors';
import type { ApprovalRequest } from '../../ports/approval';
import { PendingApprovalRegistry } from './pending_approvals';

const request = (id: string): ApprovalRequest => ({
    requestId: id,
    agentId: 'a',
    context: 'c',
    riskLevel: 'HIGH',
    requestedAt: 'now'
});

describe('PendingApprovalRegistry', () => {
    it('resolves a waiting request when a decision arrives', async () => {
        const registry = new PendingApprovalRegistry();
        const pending = registry.wait(request('r1'));
        assert.equal(registry.list().length, 1);
        assert.equal(registry.resolve({ requestId: 'r1', approved: false, approver: 'x', decidedAt: 'now', evidence: { type: 'manual-callback', verified: false } }), true);
        const decision = await pending;
        assert.equal(decision.approved, false);
        assert.equal(registry.list().length, 0);
        assert.equal(registry.resolve({ requestId: 'r1', approved: true, approver: 'x', decidedAt: 'now', evidence: { type: 'manual-callback', verified: false } }), false);
    });

    it('times out and rejects duplicates', async () => {
        const registry = new PendingApprovalRegistry();
        await assert.rejects(registry.wait(request('r2'), 10), ApprovalTimeoutError);
        const first = registry.wait(request('r3'));
        await assert.rejects(registry.wait(request('r3')), /already pending/);
        registry.abortAll();
        await assert.rejects(first, /Registry closed/);
    });
});
