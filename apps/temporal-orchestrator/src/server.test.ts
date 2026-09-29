import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { closeServer, JsonHttpClient, listen, RemoteCallError, ServiceAuth, silentLogger, type ApprovalDecision } from '@redbank/shared-core';
import { DurableWorkflowRuntime } from './runtime';
import { createOrchestratorServer } from './server';
import { InMemoryStateStore } from './state_store';
import type { WorkflowState } from './workflow';
import { createDemoActivities, demoIntent, ProvisionSovereignLedger } from './workflows/provision_sovereign_ledger';

const TOKEN = 'orchestrator-test-token-0123456789';
const decisionFor = (requestId: string, approved: boolean, comment?: string): ApprovalDecision => ({
    requestId,
    approved,
    approver: 'slack:lead.architect',
    decidedAt: new Date().toISOString(),
    comment,
    evidence: { type: 'slack-signature', verified: true }
});

describe('orchestrator API', () => {
    let server: Server;
    let base = '';
    let requestCounter = 0;
    let runtime: DurableWorkflowRuntime;
    const client = () => new JsonHttpClient({ baseUrl: base, serviceToken: TOKEN, serviceName: 'agent-gateway', retries: 0 });

    before(async () => {
        const activities = createDemoActivities({ logger: silentLogger, idGenerator: () => `req-${++requestCounter}` });
        runtime = new DurableWorkflowRuntime({ store: new InMemoryStateStore(), activities, logger: silentLogger }).register(ProvisionSovereignLedger);
        server = createOrchestratorServer({ logger: silentLogger, runtime, auth: new ServiceAuth({ token: TOKEN }), describe: () => ({ mode: 'mock' }) });
        base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
    });
    after(async () => {
        await closeServer(server);
        await runtime.idle();
    });

    const waitFor = async (workflowId: string, predicate: (state: WorkflowState) => boolean): Promise<WorkflowState> => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
            const { state } = await client().get(`/v1/workflows/${workflowId}`);
            if (predicate(state)) return state;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`workflow ${workflowId} did not reach the expected state`);
    };

    it('reports health without authentication', async () => {
        const response = await fetch(`${base}/healthz`);
        assert.equal(response.status, 200);
        const body = (await response.json()) as { status: string; workflows: string[]; missingActivities: string[]; mode: string };
        assert.equal(body.status, 'ok');
        assert.deepEqual(body.workflows, ['Provision_Sovereign_Ledger@v2']);
        assert.deepEqual(body.missingActivities, []);
        assert.equal(body.mode, 'mock');
    });

    it('requires the service token on every /v1 route', async () => {
        for (const [method, path] of [
            ['POST', '/v1/workflows'],
            ['GET', '/v1/workflows'],
            ['GET', '/v1/workflows/wf-x'],
            ['POST', '/v1/workflows/wf-x/signals'],
            ['POST', '/v1/workflows/wf-x/recover'],
            ['POST', '/v1/approvals/req-x']
        ] as const) {
            const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
            assert.equal(response.status, 401, `${method} ${path}`);
        }
        const wrong = await fetch(`${base}/v1/workflows`, { headers: { authorization: 'Bearer nope-nope-nope-nope-nope' } });
        assert.equal(wrong.status, 401);
    });

    it('starts a workflow in the background, exposes it, and resumes it through the approval callback', async () => {
        const started = await client().post('/v1/workflows', { workflow: 'Provision_Sovereign_Ledger', input: demoIntent, workflowId: 'wf-api-1' });
        assert.equal(started.workflowId, 'wf-api-1');
        assert.equal(started.state.status, 'RUNNING');

        const suspended = await waitFor('wf-api-1', (state) => state.status !== 'RUNNING');
        assert.equal(suspended.status, 'SUSPENDED');
        const requestId = (suspended.awaiting as { requestId: string }).requestId;

        const listed = await client().get('/v1/workflows');
        assert.equal(listed.workflows.length, 1);
        assert.equal(listed.workflows[0].status, 'SUSPENDED');

        const mismatch = await fetch(`${base}/v1/approvals/${requestId}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...ServiceAuth.headers(TOKEN, 'test') },
            body: JSON.stringify({ decision: decisionFor('req-other', true) })
        });
        assert.equal(mismatch.status, 400);

        const delivered = await client().post(`/v1/approvals/${requestId}`, { decision: decisionFor(requestId, true, 'go') });
        assert.equal(delivered.workflowId, 'wf-api-1');
        assert.equal(delivered.status, 'RUNNING', 'answered as soon as the resume is persisted');
        const completed = await waitFor('wf-api-1', (state) => state.status !== 'RUNNING');
        assert.equal(completed.status, 'COMPLETED');
        assert.equal((completed.outputs.requestCabApproval as { approval: ApprovalDecision }).approval.comment, 'go');

        await assert.rejects(client().post('/v1/approvals/' + requestId, { decision: decisionFor(requestId, true) }), (error: unknown) => error instanceof RemoteCallError && error.status === 404 && error.code === 'UNKNOWN_APPROVAL');
    });

    it('supports synchronous runs (wait=true), direct signals, and maps runtime errors to statuses', async () => {
        const started = await client().post('/v1/workflows', { workflow: 'Provision_Sovereign_Ledger', input: demoIntent, workflowId: 'wf-api-2', wait: true });
        assert.equal(started.state.status, 'SUSPENDED');
        const requestId = started.state.awaiting.requestId as string;

        await assert.rejects(client().post('/v1/workflows', { workflow: 'Provision_Sovereign_Ledger', input: demoIntent, workflowId: 'wf-api-2' }), (error: unknown) => error instanceof RemoteCallError && error.status === 409 && error.code === 'WORKFLOW_CONFLICT');
        await assert.rejects(client().post('/v1/workflows', { workflow: 'Nope', input: {} }), (error: unknown) => error instanceof RemoteCallError && error.status === 404 && error.code === 'UNKNOWN_WORKFLOW');
        await assert.rejects(client().post('/v1/workflows', { workflow: 'Provision_Sovereign_Ledger', input: { estate: 'x' } }), (error: unknown) => error instanceof RemoteCallError && error.status === 422 && /requirements: Required/.test(error.detail ?? ''));
        await assert.rejects(client().post('/v1/workflows', { workflow: 'bad name!', input: {} }), (error: unknown) => error instanceof RemoteCallError && error.status === 400);
        await assert.rejects(client().get('/v1/workflows/wf-missing'), (error: unknown) => error instanceof RemoteCallError && error.status === 404);
        await assert.rejects(client().post('/v1/workflows/wf-api-2/recover', {}), (error: unknown) => error instanceof RemoteCallError && error.status === 409 && /only RUNNING/.test(error.detail ?? ''));
        await assert.rejects(client().post('/v1/workflows/wf-api-2/signals', { type: 'approval', decision: decisionFor('req-wrong', true) }), (error: unknown) => error instanceof RemoteCallError && error.status === 409);
        await assert.rejects(client().post('/v1/workflows/wf-api-2/signals', { type: 'approval', decision: { requestId } }), (error: unknown) => error instanceof RemoteCallError && error.status === 400 && error.code === 'VALIDATION_FAILED');

        const denied = await client().post(`/v1/workflows/wf-api-2/signals`, { type: 'approval', decision: decisionFor(requestId, false, 'Budget frozen'), wait: true });
        assert.equal(denied.state.status, 'HALTED');
        assert.match(denied.state.haltReason, /Budget frozen/);
        await assert.rejects(client().post('/v1/workflows/wf-api-2/signals', { type: 'approval', decision: decisionFor(requestId, true) }), (error: unknown) => error instanceof RemoteCallError && error.status === 409);
    });
});
