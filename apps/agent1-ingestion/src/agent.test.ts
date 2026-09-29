import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, mockConfig, ScriptedLlmProvider, Topics, type ScriptedRule } from '@redbank/shared-core';
import { IngestionAgent } from './agent';
import { demoWebhook, mockRules } from './fixtures';
import { JamaConnector, SimulatedJamaApi } from './jama_connector';

function build(rules: ScriptedRule[] = mockRules) {
    const provider = new ScriptedLlmProvider(rules);
    const runtime = createRuntime(mockConfig({ agentId: 'agent1-ingestion' }), { provider });
    const jamaApi = new SimulatedJamaApi();
    const agent = new IngestionAgent({
        cognitive: runtime.cognitive,
        jama: new JamaConnector(jamaApi, runtime.logger),
        events: runtime.events,
        logger: runtime.logger
    });
    return { agent, runtime, provider, jamaApi };
}

describe('IngestionAgent', () => {
    it('masks PII before inference, recovers from malformed JSON and produces a verified RTM row', async () => {
        const { agent, provider, jamaApi, runtime } = build();

        const result = await agent.run(demoWebhook);

        // Nothing sensitive reached the model.
        const promptsSeen = provider.calls.flatMap((call) => call.messages.map((m) => m.content)).join('\n');
        assert.doesNotMatch(promptsSeen, /4111-1111-1111-1111|user@redbank\.local|AE07 0331/);
        assert.match(promptsSeen, /\[REDACTED_PAN\]/);
        assert.equal(result.piiRedacted, true);

        // The fixture fails once on purpose; the agent still succeeds through the recovery loop.
        assert.equal(provider.calls.length, 2);
        assert.equal(result.inference.inferredDomain, 'Consumer Account Service');
        assert.equal(result.rtm.status, 'VERIFIED');
        assert.equal(result.rtm.complianceMatch, 'PCI-DSS v4 Requirement 1.2, 4.2');
        assert.equal(jamaApi.created.length, 1);
        assert.equal(jamaApi.created[0].externalId, 'JIRA-COR-401');
        assert.deepEqual(JSON.parse(result.matrixJson)[0].jamaRequirementId, result.rtm.jamaRequirementId);

        const audit = (runtime.events as unknown as { history: Array<{ type: string; topic: string }> }).history;
        assert.ok(audit.some((event) => event.type === 'requirements.rtm.generated' && event.topic === Topics.AGENT_AUDIT));
        await runtime.close();
    });

    it('flags low-confidence inferences for review', async () => {
        const { agent, runtime } = build([
            { name: 'low', when: /.*/, respond: { inferredDomain: 'Unknown', bianServiceDomain: 'Unknown', confidence: 0.4, pciDssRequirements: [] } }
        ]);
        const result = await agent.run({ ticketId: 'JIRA-X-1', summary: 'Vague request' });
        assert.equal(result.rtm.status, 'NEEDS_REVIEW');
        assert.equal(result.rtm.complianceMatch, 'No PCI-DSS requirement identified');
        await runtime.close();
    });

    it('rejects malformed webhooks before spending any inference budget', async () => {
        const { agent, provider, runtime } = build();
        await assert.rejects(agent.run({ ticketId: 'not a key', summary: '' }));
        assert.equal(provider.calls.length, 0);
        await runtime.close();
    });
});
