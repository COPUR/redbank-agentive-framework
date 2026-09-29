import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InMemoryEventBus, silentLogger, Topics } from '@redbank/shared-core';
import { createSimulatedKillSwitchAdapters, createUnconfiguredKillSwitchAdapters, KillSwitch, type KillSwitchTarget } from './kill_switch';

const target: KillSwitchTarget = {
    agentId: 'agent2-topographer',
    workload: 'agent2-topographer',
    namespace: 'agents',
    spiffeId: 'spiffe://redbank.local/ns/agents/sa/topographer'
};

describe('KillSwitch', () => {
    it('executes the four containment steps in order and publishes an incident report', async () => {
        const adapters = createSimulatedKillSwitchAdapters();
        const bus = new InMemoryEventBus({ producer: 'agent3-scoper' });
        const killSwitch = new KillSwitch({ ...adapters, logger: silentLogger, eventBus: bus, idGenerator: () => 'inc-1' });

        const report = await killSwitch.execute(target, 'CDE_DIRECT_ACCESS_DETECTED', 'agent3-scoper');

        assert.equal(report.incidentId, 'inc-1');
        assert.equal(report.neutralised, true);
        assert.deepEqual(report.steps.map((step) => [step.step, step.status]), [
            ['revoke-identity', 'ok'],
            ['scale-to-zero', 'ok'],
            ['sever-events', 'ok'],
            ['freeze-memory', 'ok']
        ]);
        assert.deepEqual(adapters.actions, [
            'istio.revoke(spiffe://redbank.local/ns/agents/sa/topographer)',
            'k8s.scale(agents/agent2-topographer, 0)',
            'kafka.sever(agent2-topographer)',
            'pgvector.freeze(agent2-topographer)'
        ]);
        const incident = bus.history.find((event) => event.topic === Topics.COMPLIANCE_INCIDENTS);
        assert.equal(incident?.type, 'killswitch.executed');
        assert.equal(incident?.key, 'agent2-topographer');
    });

    it('keeps going when a step fails and reports incomplete containment', async () => {
        const adapters = createSimulatedKillSwitchAdapters();
        adapters.workload = {
            name: 'broken-k8s',
            async scaleToZero() {
                throw new Error('kube-apiserver unreachable');
            }
        };
        const killSwitch = new KillSwitch({ ...adapters, logger: silentLogger });

        const report = await killSwitch.execute(target, 'test', 'test');

        assert.equal(report.neutralised, false);
        assert.equal(report.steps[1].status, 'failed');
        assert.match(report.steps[1].detail, /kube-apiserver unreachable/);
        assert.equal(report.steps[2].status, 'ok', 'later steps still run');
        assert.equal(report.steps[3].status, 'ok');
    });

    it('never claims success with unconfigured live adapters', async () => {
        const killSwitch = new KillSwitch({ ...createUnconfiguredKillSwitchAdapters(), logger: silentLogger });
        const report = await killSwitch.execute(target, 'test', 'test');
        assert.equal(report.neutralised, false);
        assert.ok(report.steps.every((step) => step.status === 'skipped'));
        assert.match(report.steps[0].detail, /not configured/);
    });
});
