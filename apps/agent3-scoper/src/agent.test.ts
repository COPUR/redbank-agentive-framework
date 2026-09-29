import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, mockConfig, ScriptedLlmProvider, Topics, type ScriptedRule } from '@redbank/shared-core';
import { createSecurityRuntime } from '@redbank/security-lib';
import { ScoperAgent } from './agent';
import { compliantSubmission, demoSubmission, mockRules } from './fixtures';
import { LldSubmissionSchema } from './schemas';
import { TraGenerator } from './tra_generator';

function build(rules: ScriptedRule[] = mockRules, policy?: { killSwitchFrom: 'HIGH' | 'CRITICAL' }) {
    const provider = new ScriptedLlmProvider(rules);
    const runtime = createRuntime(mockConfig({ agentId: 'agent3-scoper' }), { provider });
    const security = createSecurityRuntime(runtime, { useLlmGuard: false });
    const agent = new ScoperAgent({
        cognitive: runtime.cognitive,
        tra: new TraGenerator(runtime.logger),
        killSwitch: security.killSwitch,
        events: runtime.events,
        logger: runtime.logger,
        policy
    });
    return { agent, runtime, provider, security };
}

describe('ScoperAgent', () => {
    it('halts the pipeline, produces a TRA and neutralises the originating agent on a CRITICAL violation', async () => {
        const { agent, runtime, security, provider } = build();

        const result = await agent.run(demoSubmission);

        assert.equal(result.haltPipeline, true);
        assert.equal(result.tra?.riskIdentifier, 'TRA-PCI-v4-012');
        assert.deepEqual(result.tra?.codes, ['CDE_DIRECT_ACCESS_DETECTED', 'FAPI2_BYPASS']);
        assert.match(result.tra?.remediation ?? '', /FAPI 2.0 mTLS/);
        assert.equal(result.incident?.neutralised, true);
        assert.equal(result.incident?.target.spiffeId, 'spiffe://redbank.local/ns/agents/sa/topographer');
        assert.deepEqual(security.simulatedActions?.slice(0, 2), [
            'istio.revoke(spiffe://redbank.local/ns/agents/sa/topographer)',
            'k8s.scale(agents/agent2-topographer, 0)'
        ]);
        const prompts = provider.calls.flatMap((call) => call.messages.map((m) => m.content)).join('\n');
        assert.doesNotMatch(prompts, /cards-oncall@redbank\.local/);
        const history = (runtime.events as unknown as { history: Array<{ topic: string; type: string }> }).history;
        assert.ok(history.some((event) => event.topic === Topics.COMPLIANCE_INCIDENTS && event.type === 'compliance.tra.generated'));
        assert.ok(history.some((event) => event.type === 'killswitch.executed'));
        await runtime.close();
    });

    it('lets compliant designs through without containment', async () => {
        const { agent, runtime, security } = build();
        const result = await agent.run(compliantSubmission);
        assert.equal(result.haltPipeline, false);
        assert.equal(result.tra, null);
        assert.equal(result.incident, null);
        assert.equal(security.simulatedActions?.length, 0);
        await runtime.close();
    });

    it('never lets the model talk it out of a deterministic CDE-bypass rule', async () => {
        const lenientModel: ScriptedRule[] = [{ name: 'lenient', when: /.*/, respond: { isValid: true, flaggedViolations: [], severity: 'NONE' } }];
        const { agent, runtime } = build(lenientModel);
        const result = await agent.run({ ...demoSubmission, lldId: 'LLD-X', origin: undefined });
        assert.equal(result.haltPipeline, true);
        assert.deepEqual(result.tra?.codes, ['CDE_DIRECT_ACCESS_DETECTED']);
        assert.equal(result.tra?.severity, 'HIGH', 'deterministic hits default to HIGH when the model said NONE');
        assert.equal(result.incident, null, 'no origin identity → no containment, escalate instead');
        await runtime.close();
    });

    it('respects the containment policy threshold', async () => {
        const highOnly: ScriptedRule[] = [{ name: 'high', when: /.*/, respond: { isValid: false, flaggedViolations: ['MISSING_MTLS'], severity: 'HIGH' } }];
        const strict = build(highOnly, { killSwitchFrom: 'HIGH' });
        const strictResult = await strict.agent.run({ ...demoSubmission, facts: {} });
        assert.equal(strictResult.incident?.neutralised, true);
        await strict.runtime.close();

        const lenient = build(highOnly);
        const lenientResult = await lenient.agent.run({ ...demoSubmission, facts: {} });
        assert.equal(lenientResult.incident, null);
        assert.equal(lenientResult.haltPipeline, true);
        await lenient.runtime.close();
    });
});

describe('TraGenerator (characterisation of the original rule)', () => {
    it('flags a direct CDE query without FAPI2 as TRA-PCI-v4-012', () => {
        const generator = new TraGenerator({ debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
        const submission = LldSubmissionSchema.parse({ lldId: 'L', service: 'CardService', content: 'x', facts: { databaseQuery: 'CDE_DIRECT_ACCESS', hasFapi2: false } });
        assert.deepEqual(generator.detectDeterministicViolations(submission), ['CDE_DIRECT_ACCESS_DETECTED']);
        const report = generator.generate(submission, { isValid: false, flaggedViolations: [], severity: 'CRITICAL' }, ['CDE_DIRECT_ACCESS_DETECTED']);
        assert.equal(report?.riskIdentifier, 'TRA-PCI-v4-012');
        assert.match(report?.violation ?? '', /PCI-DSS v4 Requirement 1.2/);
    });
});
