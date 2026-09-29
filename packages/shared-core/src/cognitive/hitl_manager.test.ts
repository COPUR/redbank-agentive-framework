import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AutoApproveGateway } from '../adapters/approval/auto_approve';
import { InMemoryEventBus } from '../adapters/events/in_memory_bus';
import { silentLogger } from '../logger';
import { Topics } from '../ports/events';
import { HitlManager } from './hitl_manager';

describe('HitlManager', () => {
    it('approves low-risk requests by policy without calling the gateway', async () => {
        const gateway = new AutoApproveGateway();
        const hitl = new HitlManager({ agentId: 'agent4', gateway, logger: silentLogger });

        const decision = await hitl.requestHumanApproval('Rename a table', 'LOW');

        assert.equal(decision.approved, true);
        assert.equal(decision.evidence.type, 'policy');
        assert.equal(gateway.requests.length, 0);
    });

    it('escalates HIGH risk to the gateway and returns its (unverified mock) decision', async () => {
        const gateway = new AutoApproveGateway({ decide: (request) => request.riskLevel !== 'CRITICAL' });
        const events = new InMemoryEventBus({ producer: 'agent4' });
        const hitl = new HitlManager({ agentId: 'agent4', gateway, logger: silentLogger, events, idGenerator: () => 'req-1' });

        const approved = await hitl.requestHumanApproval('Custom sovereign ledger build', 'HIGH', { buildScore: 2.75 });
        const denied = await hitl.requestHumanApproval('Disable CDE encryption', 'CRITICAL');

        assert.equal(approved.approved, true);
        assert.equal(approved.requestId, 'req-1');
        assert.equal(approved.evidence.type, 'mock');
        assert.equal(approved.evidence.verified, false);
        assert.equal(denied.approved, false);
        assert.equal(gateway.requests.length, 2);
        assert.deepEqual(gateway.requests[0].metadata, { buildScore: 2.75 });

        const published = events.history.filter((event) => event.topic === Topics.HITL_DECISIONS);
        assert.equal(published.length, 2);
        assert.equal(published[0].type, 'hitl.decision');
    });

    it('converts unverified approvals into denials when verified evidence is required', async () => {
        const gateway = new AutoApproveGateway();
        const hitl = new HitlManager({ agentId: 'a', gateway, logger: silentLogger, policy: { requireVerifiedEvidence: true } });
        const decision = await hitl.requestHumanApproval('deploy', 'HIGH');
        assert.equal(decision.approved, false);
        assert.match(decision.comment ?? '', /not verified/);
        // Policy decisions are unverified by design and below the human threshold, so they still pass.
        assert.equal((await hitl.requestHumanApproval('rename', 'LOW')).approved, true);
    });

    it('honours a stricter policy threshold', async () => {
        const gateway = new AutoApproveGateway();
        const hitl = new HitlManager({ agentId: 'a', gateway, logger: silentLogger, policy: { humanRequiredFrom: 'MEDIUM' } });
        await hitl.requestHumanApproval('x', 'MEDIUM');
        assert.equal(gateway.requests.length, 1);
        assert.equal(hitl.requiresHuman('LOW'), false);
    });
});
