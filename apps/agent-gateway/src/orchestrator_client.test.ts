import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createRuntime, mockConfig, PendingApprovalRegistry, type ApprovalDecision, type ApprovalRequest, type IntentEnvelope } from '@redbank/shared-core';
import { createDpopProof, createSecurityRuntime, type Jwk } from '@redbank/security-lib';
import { CompositeApprovalSink, RegistryApprovalSink } from './approval_sinks';
import { OrchestratorClient } from './orchestrator_client';
import type { ApprovalSink, WorkflowView } from './ports';
import { createGatewayServer, listen } from './server';

const PUBLIC_URL = 'https://gateway.redbank.local';
const decision = (requestId: string): ApprovalDecision => ({ requestId, approved: true, approver: 'slack:x', decidedAt: 'now', evidence: { type: 'slack-signature', verified: true } });

/** A fake orchestrator API: records calls and answers from a script. */
function fakeOrchestrator(script: Record<string, { status: number; body: unknown }>) {
    const calls: Array<{ method: string; path: string; body: unknown; headers: Record<string, string> }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const key = `${init?.method ?? 'GET'} ${url.pathname}`;
        calls.push({ method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: (init?.headers as Record<string, string>) ?? {} });
        const answer = script[key] ?? { status: 404, body: { error: 'NOT_FOUND' } };
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
    };
    return { calls, fetchImpl };
}

const envelope: IntentEnvelope = { intentId: 'abc', intent: 'Provision_Sovereign_Ledger', payload: { estate: 'x' }, submittedBy: { jkt: 'k' }, receivedAt: 'now' };
const state = { workflowId: 'wf-abc', workflow: 'Provision_Sovereign_Ledger', status: 'SUSPENDED', currentStep: 2, awaiting: { type: 'approval', requestId: 'req-1', context: 'CAB', riskLevel: 'HIGH' }, createdAt: 'c', updatedAt: 'u', outputs: { secret: 1 } };

describe('OrchestratorClient', () => {
    it('starts workflows named after the intent id, with service credentials', async () => {
        const fake = fakeOrchestrator({ 'POST /v1/workflows': { status: 202, body: { workflowId: 'wf-abc', state: { ...state, status: 'RUNNING', currentStep: 0, awaiting: undefined } } } });
        const client = new OrchestratorClient({ baseUrl: 'http://orchestrator:8082', serviceToken: 'gateway-test-token-0123456789', fetchImpl: fake.fetchImpl });
        assert.deepEqual(await client.dispatch(envelope), { accepted: true, workflowId: 'wf-abc' });
        assert.equal(fake.calls[0].headers.authorization, 'Bearer gateway-test-token-0123456789');
        assert.equal(fake.calls[0].headers['x-redbank-service'], 'agent-gateway');
        assert.deepEqual(fake.calls[0].body, { workflow: 'Provision_Sovereign_Ledger', input: { estate: 'x' }, workflowId: 'wf-abc' });
    });

    it('carries attachments inside the workflow input', async () => {
        const fake = fakeOrchestrator({ 'POST /v1/workflows': { status: 202, body: { workflowId: 'wf-abc', state: { ...state, status: 'RUNNING', currentStep: 0, awaiting: undefined } } } });
        const client = new OrchestratorClient({ baseUrl: 'http://o', serviceToken: 'gateway-test-token-0123456789', fetchImpl: fake.fetchImpl });
        const attachments = [{ name: 'estate.png', mimeType: 'image/png' as const, data: 'aGVsbG8=', description: 'context diagram' }];
        await client.dispatch({ ...envelope, attachments });
        assert.deepEqual(fake.calls[0].body, { workflow: 'Provision_Sovereign_Ledger', input: { estate: 'x', attachments }, workflowId: 'wf-abc' });
    });

    it('reports client-side rejections as not accepted and propagates outages', async () => {
        const rejected = fakeOrchestrator({ 'POST /v1/workflows': { status: 422, body: { error: 'WORKFLOW_INPUT_INVALID', detail: 'estate: Required' } } });
        const client = new OrchestratorClient({ baseUrl: 'http://o', serviceToken: 'gateway-test-token-0123456789', fetchImpl: rejected.fetchImpl });
        assert.deepEqual(await client.dispatch(envelope), { accepted: false, reason: 'WORKFLOW_INPUT_INVALID: estate: Required' });

        const down = fakeOrchestrator({ 'POST /v1/workflows': { status: 503, body: { error: 'DOWN' } } });
        const outage = new OrchestratorClient({ baseUrl: 'http://o', serviceToken: 'gateway-test-token-0123456789', fetchImpl: down.fetchImpl });
        await assert.rejects(outage.dispatch(envelope), /HTTP 503/);
        assert.equal(down.calls.length, 2, 'one retry for a 5xx');
    });

    it('delivers approvals by request id and reads the public projection of a workflow', async () => {
        const fake = fakeOrchestrator({
            'POST /v1/approvals/req-1': { status: 200, body: { workflowId: 'wf-abc', requestId: 'req-1', status: 'RUNNING' } },
            'POST /v1/approvals/req-gone': { status: 409, body: { error: 'WORKFLOW_CONFLICT' } },
            'GET /v1/workflows/wf-abc': { status: 200, body: { workflowId: 'wf-abc', summary: { steps: 6 }, state } }
        });
        const client = new OrchestratorClient({ baseUrl: 'http://o', serviceToken: 'gateway-test-token-0123456789', fetchImpl: fake.fetchImpl });
        assert.deepEqual(await client.deliver(decision('req-1')), { delivered: true, target: 'orchestrator-http', workflowId: 'wf-abc', status: 'RUNNING' });
        assert.deepEqual(await client.deliver(decision('req-gone')), { delivered: false, reason: 'already-decided' });
        assert.deepEqual(await client.deliver(decision('req-unknown')), { delivered: false, reason: 'unknown' });
        const view = await client.get('wf-abc');
        assert.deepEqual(view, { workflowId: 'wf-abc', workflow: 'Provision_Sovereign_Ledger', status: 'SUSPENDED', currentStep: 2, steps: 6, awaiting: state.awaiting, haltReason: undefined, error: undefined, createdAt: 'c', updatedAt: 'u' });
        assert.ok(!('outputs' in (view as object)), 'step outputs never reach the public projection');
        assert.equal(await client.get('wf-missing'), null);
    });
});

describe('approval sinks', () => {
    it('tries the in-process registry first, then the orchestrator', async () => {
        const registry = new PendingApprovalRegistry();
        const seen: string[] = [];
        const remote: ApprovalSink = {
            name: 'remote',
            deliver: async (d) => {
                seen.push(d.requestId);
                return d.requestId === 'req-remote' ? { delivered: true, target: 'remote', workflowId: 'wf-1' } : { delivered: false, reason: 'unknown' };
            }
        };
        const sink = new CompositeApprovalSink([new RegistryApprovalSink(registry), remote]);
        assert.equal(sink.name, 'pending-approvals+remote');

        const request: ApprovalRequest = { requestId: 'req-local', agentId: 'a', context: 'c', riskLevel: 'HIGH', requestedAt: 'now' };
        const pending = registry.wait(request, 1_000);
        assert.deepEqual(await sink.deliver(decision('req-local')), { delivered: true, target: 'pending-approvals' });
        assert.equal((await pending).approved, true);
        assert.deepEqual(seen, [], 'the orchestrator is not asked about a request the registry owned');

        assert.deepEqual(await sink.deliver(decision('req-remote')), { delivered: true, target: 'remote', workflowId: 'wf-1' });
        assert.deepEqual(await sink.deliver(decision('req-nobody')), { delivered: false, reason: 'unknown' });
    });
});

describe('gateway workflow reads', () => {
    const runtime = createRuntime(mockConfig({ agentId: 'agent-gateway' }));
    const security = createSecurityRuntime(runtime, { useLlmGuard: false });
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const publicJwk = publicKey.export({ format: 'jwk' }) as Jwk;
    let server: Server;
    let base = '';
    const view: WorkflowView = { workflowId: 'wf-1', workflow: 'W', status: 'SUSPENDED', currentStep: 2, steps: 6, awaiting: { type: 'approval', requestId: 'req-1', context: 'CAB', riskLevel: 'HIGH' }, createdAt: 'c', updatedAt: 'u' };

    before(async () => {
        server = createGatewayServer({
            logger: runtime.logger,
            promptGuard: security.promptGuard,
            dispatcher: { name: 'noop', dispatch: async () => ({ accepted: true, workflowId: 'wf-1' }) },
            approvals: new RegistryApprovalSink(new PendingApprovalRegistry()),
            workflows: { name: 'stub', get: async (id) => (id === 'wf-1' ? view : null) },
            replayCache: security.replayCache,
            publicUrl: PUBLIC_URL,
            mode: 'mock',
            requireDpop: false
        });
        base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
    });
    after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await runtime.close();
    });

    it('returns the projection to proven callers only, even when intents allow anonymous callers', async () => {
        assert.equal((await fetch(`${base}/v1/workflows/wf-1`)).status, 401);
        const proof = () => createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'GET', htu: `${PUBLIC_URL}/v1/workflows/wf-1` });
        const ok = await fetch(`${base}/v1/workflows/wf-1`, { headers: { dpop: proof() } });
        assert.equal(ok.status, 200);
        assert.deepEqual(await ok.json(), view);
        const missing = await fetch(`${base}/v1/workflows/wf-2`, { headers: { dpop: createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'GET', htu: `${PUBLIC_URL}/v1/workflows/wf-2` }) } });
        assert.equal(missing.status, 404);
        const wrongMethodProof = await fetch(`${base}/v1/workflows/wf-1`, { headers: { dpop: createDpopProof({ privateKey, publicJwk, alg: 'ES256', htm: 'POST', htu: `${PUBLIC_URL}/v1/workflows/wf-1` }) } });
        assert.equal(wrongMethodProof.status, 401, 'a proof for another method is rejected');
    });
});
