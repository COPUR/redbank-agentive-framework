import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
    ActivityExecutionError,
    CompositeActivityExecutor,
    InMemoryEventBus,
    LocalActivityExecutor,
    silentLogger,
    Topics,
    WorkflowInputError,
    WorkflowNotFoundError,
    WorkflowStateError,
    type ApprovalDecision,
    type ApprovalRequest
} from '@redbank/shared-core';
import { DurableWorkflowRuntime, isRetryable } from './runtime';
import type { WorkflowDefinition } from './workflow';
import { FileStateStore, InMemoryStateStore } from './state_store';
import { buildLldSubmission, createDemoActivities, demoIntent, demoViolationIntent, ProvisionSovereignLedger, type BuildVsBuyOutcome } from './workflows/provision_sovereign_ledger';

const approval = (requestId: string, approved: boolean): ApprovalDecision => ({
    requestId,
    approved,
    approver: 'lead.architect',
    decidedAt: new Date().toISOString(),
    evidence: { type: 'slack-signature', verified: true }
});

const WORKFLOW = 'Provision_Sovereign_Ledger';

describe('DurableWorkflowRuntime', () => {
    let dir = '';
    before(async () => {
        dir = await mkdtemp(join(tmpdir(), 'redbank-wf-'));
    });
    after(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('suspends on approval, survives a runtime restart and completes after the signal', async () => {
        const requested: ApprovalRequest[] = [];
        const events = new InMemoryEventBus({ producer: 'orchestrator' });
        const activities = createDemoActivities({ logger: silentLogger, onApprovalRequested: (request) => void requested.push(request), idGenerator: () => 'req-cab-1' });
        const build = () => new DurableWorkflowRuntime({ store: new FileStateStore(dir), activities, logger: silentLogger, events }).register(ProvisionSovereignLedger);

        const first = build();
        const suspended = await first.start(WORKFLOW, demoIntent, 'wf-test-1');

        assert.equal(suspended.status, 'SUSPENDED');
        assert.equal(suspended.version, 2);
        assert.equal(suspended.currentStep, 2);
        const awaiting = suspended.awaiting?.type === 'approval' ? suspended.awaiting : undefined;
        assert.deepEqual(awaiting, {
            type: 'approval',
            requestId: 'req-cab-1',
            context: awaiting?.context,
            riskLevel: 'HIGH',
            agentId: 'temporal-orchestrator',
            requestedAt: awaiting?.requestedAt,
            // The structured metadata the console classifies the queue entry by (ADR 0014).
            metadata: { kind: 'approval-gate', workflowId: 'wf-test-1', subject: demoIntent.initiative, initiative: demoIntent.initiative, matrix: { build: 2.75, buy: 1.7 } }
        });
        assert.match(awaiting?.requestedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
        assert.match(suspended.awaiting?.context ?? '', /CAB approval for a custom build of "Sovereign Ledger for Retail Deposits" \(matrix 2\.75 vs 1\.70, est\. \$2,400,000; current component TDI 15 HOLD\)/);
        assert.equal(requested.length, 1);
        assert.deepEqual(requested[0].metadata, { workflowId: 'wf-test-1', subject: demoIntent.initiative, initiative: demoIntent.initiative, matrix: { build: 2.75, buy: 1.7 } });
        assert.deepEqual(Object.keys(suspended.outputs), ['assessTechDebt', 'evaluateBuildVsBuy']);

        // The state is on disk, not in memory.
        const onDisk = JSON.parse(await readFile(join(dir, 'wf-test-1.json'), 'utf8'));
        assert.equal(onDisk.status, 'SUSPENDED');

        // A brand-new runtime (as after a pod restart) picks it up.
        const second = build();
        const completed = await second.signal('wf-test-1', { type: 'approval', decision: approval('req-cab-1', true) });

        assert.equal(completed.status, 'COMPLETED');
        assert.equal(completed.awaiting, undefined);
        assert.deepEqual(Object.keys(completed.outputs), ['assessTechDebt', 'evaluateBuildVsBuy', 'requestCabApproval', 'proposeTopology', 'scanDesign', 'deploy']);
        assert.deepEqual((completed.outputs.deploy as { schemas: string[] }).schemas, ['Account Service', 'Card Service (CDE)']);
        assert.deepEqual(completed.history.map((entry) => entry.event), [
            'started',
            'step-started',
            'step-completed',
            'step-started',
            'step-completed',
            'step-started',
            'suspended',
            'resumed',
            'step-started',
            'step-completed',
            'step-started',
            'step-completed',
            'step-started',
            'step-completed',
            'completed'
        ]);
        const published = events.history.filter((event) => event.topic === Topics.WORKFLOW_EVENTS).map((event) => event.type);
        assert.deepEqual(published, ['workflow.started', 'workflow.suspended', 'workflow.completed']);
    });

    it('halts when the approval is denied and refuses further signals', async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-cab-2' });
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);

        await runtime.start(WORKFLOW, demoIntent, 'wf-test-2');
        const halted = await runtime.signal('wf-test-2', { type: 'approval', decision: { ...approval('req-cab-2', false), comment: 'Budget frozen' } });

        assert.equal(halted.status, 'HALTED');
        assert.match(halted.haltReason ?? '', /denied by lead.architect \(Budget frozen\)/);
        assert.equal(halted.outputs.deploy, undefined, 'deployment never ran');
        await assert.rejects(runtime.signal('wf-test-2', { type: 'approval', decision: approval('req-cab-2', true) }), WorkflowStateError);
    });

    it('halts on a compliance violation after approval, and on a BUY_SAAS recommendation before it', async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-cab-v' });
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);

        await runtime.start(WORKFLOW, demoViolationIntent, 'wf-violation');
        const halted = await runtime.signal('wf-violation', { type: 'approval', decision: approval('req-cab-v', true) });
        assert.equal(halted.status, 'HALTED');
        assert.match(halted.haltReason ?? '', /scanDesign: LLD-wf-violation: CDE_DIRECT_ACCESS_DETECTED/);
        assert.ok(halted.outputs.proposeTopology, 'topology was proposed before the scan');
        assert.equal(halted.outputs.deploy, undefined);

        activities['agent4.assess'] = async () => {
            const outcome: BuildVsBuyOutcome = { initiative: 'x', matrix: { decision: 'BUY_SAAS', buildScore: 1.2, buyScore: 2.4, margin: 1.2 }, riskLevel: 'LOW' };
            return outcome;
        };
        const saas = await runtime.start(WORKFLOW, demoIntent, 'wf-saas');
        assert.equal(saas.status, 'HALTED');
        assert.match(saas.haltReason ?? '', /requestCabApproval: matrix recommends BUY_SAAS/);
    });

    it('approves by policy below the human threshold without suspending', async () => {
        const activities = createDemoActivities({ logger: silentLogger });
        activities['agent4.assess'] = async () => {
            const outcome: BuildVsBuyOutcome = { initiative: 'x', matrix: { decision: 'BUILD_CUSTOM', buildScore: 2.5, buyScore: 1.5, margin: 1 }, riskLevel: 'MEDIUM' };
            return outcome;
        };
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        const completed = await runtime.start(WORKFLOW, demoIntent, 'wf-policy');
        assert.equal(completed.status, 'COMPLETED');
        const gate = completed.outputs.requestCabApproval as { approval: ApprovalDecision };
        assert.equal(gate.approval.approver, 'policy:temporal-orchestrator');
        assert.deepEqual(gate.approval.evidence, { type: 'policy', verified: false });
    });

    it('validates the workflow input and rejects signals for the wrong request, unknown workflows and unknown activities', async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-cab-3' });
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        await assert.rejects(runtime.start(WORKFLOW, {}, 'wf-invalid'), (error: unknown) => error instanceof WorkflowInputError && /estate: Required/.test(error.message));
        await assert.rejects(runtime.start(WORKFLOW, demoIntent, '../etc/passwd'), WorkflowInputError);
        assert.equal(await runtime.get('wf-invalid'), null, 'nothing persisted for invalid input');
        await runtime.start(WORKFLOW, demoIntent, 'wf-test-3');

        await assert.rejects(runtime.signal('wf-test-3', { type: 'approval', decision: approval('req-other', true) }), /does not match pending request/);
        await assert.rejects(runtime.signal('wf-missing', { type: 'approval', decision: approval('x', true) }), WorkflowNotFoundError);
        await assert.rejects(runtime.start('Unknown_Workflow', {}), /Unknown workflow/);

        const broken = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities: {}, logger: silentLogger }).register(ProvisionSovereignLedger);
        assert.deepEqual(broken.missingActivities(), ['agent5.assessTechDebt', 'agent4.assess', 'hitl.requestCabApproval', 'agent2.proposeTopology', 'agent3.scanDesign', 'gitops.deploy']);
        const failed = await broken.start(WORKFLOW, demoIntent, 'wf-test-4');
        assert.equal(failed.status, 'FAILED');
        assert.match(failed.error ?? '', /No activity registered/);
        assert.deepEqual(runtime.missingActivities(), []);
        assert.deepEqual(runtime.workflows().map((definition) => definition.name), [WORKFLOW]);
    });

    it('records activity exceptions as FAILED without losing earlier outputs', async () => {
        const activities = createDemoActivities({ logger: silentLogger });
        activities['agent4.assess'] = async () => {
            throw new Error('inference endpoint down');
        };
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        const failed = await runtime.start(WORKFLOW, demoIntent, 'wf-test-5');
        assert.equal(failed.status, 'FAILED');
        assert.match(failed.error ?? '', /evaluateBuildVsBuy: inference endpoint down/);
        assert.ok(failed.outputs.assessTechDebt);
    });

    it('runs in the background when asked and reports what is waiting', async () => {
        const store = new InMemoryStateStore();
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-bg' });
        const runtime = new DurableWorkflowRuntime({ store, activities, logger: silentLogger }).register(ProvisionSovereignLedger);

        const started = await runtime.start(WORKFLOW, demoIntent, 'wf-bg', { background: true });
        assert.equal(started.status, 'RUNNING');
        assert.equal(started.currentStep, 0);
        await runtime.idle();
        const suspended = await runtime.get('wf-bg');
        assert.equal(suspended?.status, 'SUSPENDED');
        assert.equal((await runtime.findAwaiting('req-bg'))?.workflowId, 'wf-bg');
        assert.equal(await runtime.findAwaiting('req-nope'), null);

        const resumed = await runtime.signal('wf-bg', { type: 'approval', decision: approval('req-bg', true) }, { background: true });
        assert.equal(resumed.status, 'RUNNING');
        assert.equal(resumed.currentStep, 3);
        await runtime.idle();
        assert.equal((await runtime.get('wf-bg'))?.status, 'COMPLETED');

        const listed = await runtime.list();
        assert.equal(listed.length, 1);
        assert.deepEqual({ ...listed[0], createdAt: '', updatedAt: '' }, { workflowId: 'wf-bg', workflow: WORKFLOW, version: 2, parent: undefined, status: 'COMPLETED', currentStep: 6, steps: 6, awaiting: undefined, haltReason: undefined, error: undefined, createdAt: '', updatedAt: '' });
    });

    it('routes activities through a composite executor (local gate + agent workers)', async () => {
        const demo = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-x' });
        const gate = new LocalActivityExecutor({ 'hitl.requestCabApproval': demo['hitl.requestCabApproval'], 'gitops.deploy': demo['gitops.deploy'] });
        const calls: string[] = [];
        const workers = new LocalActivityExecutor(
            Object.fromEntries(
                Object.entries(demo)
                    .filter(([name]) => name.startsWith('agent'))
                    .map(([name, activity]) => [name, async (ctx: Parameters<typeof activity>[0]) => (calls.push(name), activity(ctx))])
            )
        );
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities: new CompositeActivityExecutor([gate, workers]), logger: silentLogger }).register(ProvisionSovereignLedger);
        assert.equal(runtime.describeActivities().length, 6);
        await runtime.start(WORKFLOW, demoIntent, 'wf-composite');
        const done = await runtime.signal('wf-composite', { type: 'approval', decision: approval('req-x', true) });
        assert.equal(done.status, 'COMPLETED');
        assert.deepEqual(calls, ['agent5.assessTechDebt', 'agent4.assess', 'agent2.proposeTopology', 'agent3.scanDesign']);
    });
});

describe('DurableWorkflowRuntime concurrency and safety', () => {
    it('lets exactly one of two concurrent signals advance the workflow', async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-race' });
        let deployments = 0;
        activities['gitops.deploy'] = async () => {
            deployments += 1;
            return { ok: true };
        };
        const store = new InMemoryStateStore();
        const runtime = new DurableWorkflowRuntime({ store, activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        await runtime.start(WORKFLOW, demoIntent, 'wf-race');

        const results = await Promise.allSettled([
            runtime.signal('wf-race', { type: 'approval', decision: approval('req-race', true) }),
            runtime.signal('wf-race', { type: 'approval', decision: approval('req-race', true) })
        ]);
        const fulfilled = results.filter((result) => result.status === 'fulfilled');
        const rejected = results.filter((result) => result.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.match(String((rejected[0] as PromiseRejectedResult).reason), /Concurrent modification|only SUSPENDED/);
        assert.equal(deployments, 1, 'the deployment step ran exactly once');
    });

    it('refuses to reuse a workflow id and rejects unverified approvals when required', async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-v' });
        const runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger, requireVerifiedApprovals: true }).register(ProvisionSovereignLedger);
        await runtime.start(WORKFLOW, demoIntent, 'wf-once');
        await assert.rejects(runtime.start(WORKFLOW, demoIntent, 'wf-once'), /already exists/);
        await assert.rejects(
            runtime.signal('wf-once', { type: 'approval', decision: { ...approval('req-v', true), evidence: { type: 'mock', verified: false } } }),
            /unverified evidence/
        );
        const state = await runtime.get('wf-once');
        assert.equal(state?.status, 'SUSPENDED', 'an unverified approval changes nothing');
        const halted = await runtime.signal('wf-once', { type: 'approval', decision: { ...approval('req-v', false), evidence: { type: 'mock', verified: false } } });
        assert.equal(halted.status, 'HALTED', 'denials never need verification');
    });

    it('recovers a workflow left RUNNING by a crash, re-running the in-flight step', async () => {
        const store = new InMemoryStateStore();
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => 'req-rec' });
        let calls = 0;
        activities['agent5.assessTechDebt'] = async () => {
            calls += 1;
            if (calls === 1) throw Object.assign(new Error('simulated crash'), { crash: true });
            return { tdi: 1 };
        };
        const crashed = new DurableWorkflowRuntime({ store, activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        // Simulate a crash: the activity throws, but we pretend the process died before recording FAILED
        // by seeding the store with a RUNNING state directly.
        await crashed.start(WORKFLOW, demoIntent, 'wf-crash').catch(() => undefined);
        const stored = (await store.load('wf-crash'))!;
        await store.save({ ...stored, status: 'RUNNING', error: undefined, revision: stored.revision + 1 }, stored.revision);

        const fresh = new DurableWorkflowRuntime({ store, activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        await assert.rejects(fresh.signal('wf-crash', { type: 'approval', decision: approval('req-rec', true) }), /only SUSPENDED/);
        const recovered = await fresh.recover('wf-crash');
        assert.equal(recovered.status, 'SUSPENDED', 'recovery re-ran step 1 and progressed to the approval gate');
        assert.equal(calls, 2);
        await assert.rejects(fresh.recover('wf-crash'), /only RUNNING/);
    });
});

describe('Provision_Sovereign_Ledger step inputs', () => {
    it('turns the proposed topology into an LLD submission attributed to Agent 2', () => {
        const submission = buildLldSubmission(
            demoViolationIntent,
            { estate: 'Retail Core (AE)', boundedContexts: [{ name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG' }], ddl: { 'Card Service (CDE)': 'CREATE TABLE tbl_cards (...);' } },
            'wf-9'
        );
        assert.equal(submission.lldId, 'LLD-wf-9');
        assert.equal(submission.service, 'Card Service (CDE)');
        assert.match(submission.content as string, /Card Service \(CDE\): ORA-CORE-01 \(STRANGLER_FIG, CDE\)/);
        assert.match(submission.content as string, /CREATE TABLE tbl_cards/);
        assert.deepEqual(submission.facts, { databaseQuery: 'CDE_DIRECT_ACCESS', hasFapi2: false, hasMtls: true });
        assert.equal((submission.origin as { agentId: string }).agentId, 'agent2-topographer');
    });
});

describe('FileStateStore', () => {
    it('refuses unsafe ids and lists persisted workflows', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'redbank-store-'));
        const store = new FileStateStore(dir);
        assert.throws(() => store.pathFor('../etc/passwd'));
        assert.deepEqual(await store.list(), []);
        const state = { workflowId: 'wf-a', workflow: 'w', version: 1, revision: 0, status: 'RUNNING' as const, input: null, currentStep: 0, outputs: {}, history: [], createdAt: 'now', updatedAt: 'now' };
        await store.save(state, undefined);
        await assert.rejects(store.save(state, undefined), WorkflowStateError, 'creating twice is a conflict');
        await assert.rejects(store.save({ ...state, revision: 5 }, 3), WorkflowStateError, 'stale revision is a conflict');
        await store.save({ ...state, revision: 1 }, 0);
        assert.equal((await store.list()).length, 1);
        assert.equal((await store.load('wf-a'))?.workflowId, 'wf-a');
        assert.equal(await store.load('wf-b'), null);
        await rm(dir, { recursive: true, force: true });
    });
});

describe('DurableWorkflowRuntime retry policy', () => {
    const flaky: WorkflowDefinition = {
        name: 'Flaky',
        version: 1,
        steps: [{ name: 'call', activity: 'worker.call', retry: { maxAttempts: 3, initialDelayMs: 10, backoffFactor: 2 } }, { name: 'done', activity: 'worker.done' }]
    };

    it('retries retryable activity failures with backoff and records every attempt', async () => {
        let calls = 0;
        const delays: number[] = [];
        const runtime = new DurableWorkflowRuntime({
            store: new InMemoryStateStore(),
            logger: silentLogger,
            sleep: async (ms) => void delays.push(ms),
            activities: {
                'worker.call': async () => {
                    calls += 1;
                    if (calls < 3) throw new ActivityExecutionError('worker.call', `worker unavailable (${calls})`, { retryable: true, status: 503 });
                    return { ok: true };
                },
                'worker.done': async () => ({ done: true })
            }
        }).register(flaky);

        const state = await runtime.start('Flaky', {}, 'wf-flaky-1');
        assert.equal(state.status, 'COMPLETED');
        assert.equal(calls, 3);
        assert.deepEqual(delays, [10, 20]);
        assert.deepEqual(
            state.history.filter((entry) => entry.event === 'step-retried').map((entry) => entry.detail),
            ['attempt 1/3 failed: worker unavailable (1)', 'attempt 2/3 failed: worker unavailable (2)']
        );
    });

    it('fails at once on final errors and after the last attempt on persistent ones', async () => {
        let calls = 0;
        const runtime = new DurableWorkflowRuntime({
            store: new InMemoryStateStore(),
            logger: silentLogger,
            sleep: async () => undefined,
            defaultRetry: { maxAttempts: 4, initialDelayMs: 1 },
            activities: {
                'worker.call': async (ctx) => {
                    calls += 1;
                    const mode = (ctx.input as { mode: string }).mode;
                    if (mode === 'invalid') throw new ActivityExecutionError('worker.call', 'input rejected [ACTIVITY_INPUT_INVALID]', { retryable: false, status: 422 });
                    throw new ActivityExecutionError('worker.call', 'worker down', { retryable: true, status: 503 });
                },
                'worker.done': async () => ({ done: true })
            }
        }).register({ ...flaky, steps: flaky.steps.map((step) => ({ ...step, retry: undefined })) });

        const invalid = await runtime.start('Flaky', { mode: 'invalid' }, 'wf-flaky-2');
        assert.equal(invalid.status, 'FAILED');
        assert.equal(calls, 1, 'a 422 is never retried');
        assert.match(invalid.error ?? '', /input rejected/);

        calls = 0;
        const down = await runtime.start('Flaky', { mode: 'down' }, 'wf-flaky-3');
        assert.equal(down.status, 'FAILED');
        assert.equal(calls, 4, 'the default policy applies when the step has none');
        assert.equal(down.history.filter((entry) => entry.event === 'step-retried').length, 3);
    });

    it('classifies errors', () => {
        assert.equal(isRetryable(new ActivityExecutionError('a', 'x', { retryable: true })), true);
        assert.equal(isRetryable(new ActivityExecutionError('a', 'x', { retryable: false })), false);
        assert.equal(isRetryable(new WorkflowInputError('bad input')), false);
        assert.equal(isRetryable(new Error('socket hang up')), true);
    });
});
