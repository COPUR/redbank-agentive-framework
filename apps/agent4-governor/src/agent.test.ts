import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AutoApproveGateway, createRuntime, messageText, mockConfig, ScriptedLlmProvider, Topics, type ScriptedRule } from '@redbank/shared-core';
import { GovernorAgent } from './agent';
import { StrategicDecisionHelper } from './decision_matrix';
import { demoRequest, mockRules } from './fixtures';

function build(rules: ScriptedRule[] = mockRules, decide: boolean | ((r: { riskLevel: string }) => boolean) = true) {
    const provider = new ScriptedLlmProvider(rules);
    const approvalGateway = new AutoApproveGateway({ decide });
    const runtime = createRuntime(mockConfig({ agentId: 'agent4-governor' }), { provider, approvalGateway });
    const agent = new GovernorAgent({ cognitive: runtime.cognitive, matrix: new StrategicDecisionHelper(runtime.logger), hitl: runtime.hitl, events: runtime.events, logger: runtime.logger });
    return { agent, runtime, provider, approvalGateway };
}

describe('GovernorAgent', () => {
    it('recovers from an out-of-range score, decides BUILD_CUSTOM and captures a HIGH-risk approval', async () => {
        const { agent, runtime, provider, approvalGateway } = build();

        const result = await agent.run(demoRequest);

        assert.equal(provider.calls.length, 2, 'first answer violated the 1..3 score contract');
        assert.match(messageText(provider.calls[1].messages.at(-1)!), /customBuild\.sovereignty/);
        assert.equal(result.matrix.decision, 'BUILD_CUSTOM');
        assert.equal(result.matrix.buildScore.toFixed(2), '2.75');
        assert.equal(result.matrix.buyScore.toFixed(2), '1.70');
        assert.equal(result.riskLevel, 'HIGH');
        assert.equal(result.outcome, 'APPROVED_FOR_GITOPS');
        assert.equal(approvalGateway.requests.length, 1);
        assert.equal(approvalGateway.requests[0].riskLevel, 'HIGH');
        assert.doesNotMatch(JSON.stringify(approvalGateway.requests[0]), /cfo@redbank\.ae/);
        assert.equal(result.approval?.evidence.verified, false, 'mock approvals are never reported as verified');
        const history = (runtime.events as unknown as { history: Array<{ topic: string; type: string }> }).history;
        assert.ok(history.some((event) => event.topic === Topics.HITL_DECISIONS));
        assert.ok(history.some((event) => event.type === 'governance.decision'));
        await runtime.close();
    });

    it('halts when the human denies', async () => {
        const { agent, runtime } = build(mockRules, false);
        const result = await agent.run(demoRequest);
        assert.equal(result.outcome, 'REJECTED_BY_HUMAN');
        await runtime.close();
    });

    it('does not ask a human when the matrix prefers the SaaS option', async () => {
        const saasWins: ScriptedRule[] = [
            { name: 'weak-build', when: /.*/, respond: { customBuild: { sovereignty: 1, apiCustomization: 1, sla: 1, tco: 1 }, estimatedBuildCostUsd: 100, rationale: 'r' } }
        ];
        const { agent, runtime, approvalGateway } = build(saasWins);
        const result = await agent.run(demoRequest);
        assert.equal(result.outcome, 'BUY_SAAS');
        assert.equal(approvalGateway.requests.length, 0);
        await runtime.close();
    });

    it('escalates very expensive builds as CRITICAL', async () => {
        const huge: ScriptedRule[] = [
            { name: 'huge', when: /.*/, respond: { customBuild: { sovereignty: 3, apiCustomization: 3, sla: 3, tco: 3 }, estimatedBuildCostUsd: 9_000_000, rationale: 'r' } }
        ];
        const { agent, runtime, approvalGateway } = build(huge);
        await agent.run(demoRequest);
        assert.equal(approvalGateway.requests[0].riskLevel, 'CRITICAL');
        await runtime.close();
    });
});

describe('StrategicDecisionHelper (characterisation)', () => {
    it('keeps the ARB weights and the original demo outcome', () => {
        const helper = new StrategicDecisionHelper();
        const outcome = helper.evaluateBuildVsBuy({ sovereignty: 3, apiCustomization: 3, sla: 2, tco: 3 }, { sovereignty: 1, apiCustomization: 2, sla: 3, tco: 1 });
        assert.deepEqual(outcome.weights, { sovereignty: 0.3, apiCustomization: 0.2, sla: 0.25, tco: 0.25 });
        assert.equal(outcome.buildScore.toFixed(2), '2.75');
        assert.equal(outcome.buyScore.toFixed(2), '1.70');
        assert.equal(outcome.decision, 'BUILD_CUSTOM');
        assert.throws(() => new StrategicDecisionHelper(undefined, { sovereignty: 0.5, apiCustomization: 0.5, sla: 0.5, tco: 0.5 }));
    });
});
