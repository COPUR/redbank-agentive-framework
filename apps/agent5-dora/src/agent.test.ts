import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootstrapAgent, createRuntime, InMemoryEventBus, messageText, mockConfig, ScriptedLlmProvider, silentLogger, Topics } from '@redbank/shared-core';
import { createActivities, subscribeToCdc } from './activities';
import { DoraAgent } from './agent';
import { DebtCalculator } from './debt_calculator';
import { demoEvent, healthyEvent, mockRules } from './fixtures';
import { SimulatedIssueTracker } from './issue_tracker';

function build() {
    const provider = new ScriptedLlmProvider(mockRules);
    const runtime = createRuntime(mockConfig({ agentId: 'agent5-dora' }), { provider });
    const issues = new SimulatedIssueTracker();
    const agent = new DoraAgent({ cognitive: runtime.cognitive, debt: new DebtCalculator(runtime.logger), issues, events: runtime.events, logger: runtime.logger });
    return { agent, runtime, provider, issues };
}

describe('DoraAgent', () => {
    it('puts a coupled monolith with an out-of-band change on HOLD and raises a refactoring epic', async () => {
        const { agent, runtime, issues, provider } = build();

        const result = await agent.handle(demoEvent);

        assert.equal(result.debt.techRadar, 'HOLD');
        assert.equal(result.debt.complexity, 20, '5 base + 10 monolith + 5 pipeline bypass');
        assert.equal(result.debt.riskWeight, 1);
        assert.equal(result.debt.tdi, 20);
        assert.equal(result.epicKey, 'TECH-DEBT-1');
        assert.deepEqual(issues.epics[0].labels, ['TECH-DEBT-REFACTOR', 'strangler-fig', 'radar-hold']);
        const prompts = provider.calls.flatMap((call) => call.messages.map(messageText)).join('\n');
        assert.doesNotMatch(prompts, /4111-1111-1111-1111|dba\.oncall@redbank\.local/);
        await runtime.close();
    });

    it('leaves healthy services alone', async () => {
        const { agent, runtime, issues } = build();
        const result = await agent.handle(healthyEvent);
        assert.equal(result.debt.techRadar, 'ADOPT');
        assert.equal(result.debt.tdi, 1);
        assert.equal(result.epicKey, null);
        assert.equal(issues.epics.length, 0);
        await runtime.close();
    });
});

describe('Agent 5 in serve mode', () => {
    it('assesses CMDB change events as they arrive on the bus and dead-letters the ones it cannot', async () => {
        const events = new InMemoryEventBus({ producer: 'cmdb-cdc' });
        let stop: (() => void) | undefined;
        const summary = await bootstrapAgent(
            {
                agentId: 'agent5-dora',
                env: { REDBANK_MODE: 'mock', LOG_LEVEL: 'silent', AGENT_MODE: 'serve', AGENT_PORT: '0', HITL_AUTO_APPROVE_DELAY_MS: '0' },
                logger: silentLogger,
                mockRules,
                events,
                activities: createActivities,
                background: subscribeToCdc,
                shutdownSignal: new Promise<void>((resolve) => {
                    stop = resolve;
                }),
                onListening: () => {
                    void (async () => {
                        await events.publish(Topics.CMDB_CDC, 'cmdb.component.changed', demoEvent, { key: demoEvent.component });
                        await events.publish(Topics.CMDB_CDC, 'cmdb.component.changed', { nonsense: true });
                        stop?.();
                    })();
                }
            },
            async () => undefined
        );
        assert.equal(summary.outcome, 'SUCCESS');
        const audit = events.history.filter((event) => event.topic === Topics.AGENT_AUDIT && event.type === 'techradar.assessed');
        assert.equal(audit.length, 1);
        assert.equal((audit[0].payload as { techRadar: string }).techRadar, 'HOLD');
        const dead = events.history.filter((event) => event.topic === Topics.DEAD_LETTER);
        assert.equal(dead.length, 1, 'the invalid event was dead-lettered, not lost');
        assert.match((dead[0].payload as { error: string }).error, /component/);
        assert.equal((dead[0].payload as { consumer: string }).consumer, 'cmdb-cdc');
        process.exitCode = undefined;
    });
});

describe('DebtCalculator (characterisation of the original scoring)', () => {
    const calculator = new DebtCalculator();

    it('scores a coupled monolith exactly as before: complexity 15, risk 1.0, TDI 15, HOLD', () => {
        const debt = calculator.analyzeArchitectureDebt('Cards_Domain_Oracle_DB', { isMonolith: true, hasDirectDbCoupling: true });
        assert.equal(debt.complexity, 15);
        assert.equal(debt.riskWeight, 1);
        assert.equal(debt.tdi, 15);
        assert.equal(debt.techRadar, 'HOLD');
        assert.equal(debt.raiseEpic, true);
    });

    it('keeps the baseline for a clean service and marks uncoupled monoliths for assessment', () => {
        assert.equal(calculator.analyzeArchitectureDebt('svc', { isMonolith: false, hasDirectDbCoupling: false }).tdi, 1);
        assert.equal(calculator.analyzeArchitectureDebt('mono', { isMonolith: true, hasDirectDbCoupling: false }).techRadar, 'ASSESS');
        assert.equal(calculator.calculateTdi(15, 1), 15);
    });
});
