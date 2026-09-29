import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { closeServer, listen, silentLogger } from '@redbank/shared-core';
import type { WorkflowStateLike } from './approvals';
import { resolveUser } from './identity';
import { ConsoleOrchestratorClient } from './orchestrator';
import { createConsoleServer, timelineOf } from './server';

const TOKEN = 'console-test-token-0123456789';

const suspendedState: WorkflowStateLike = {
    workflowId: 'wf-1',
    workflow: 'Fleet_Develop_Estate',
    status: 'SUSPENDED',
    currentStep: 2,
    input: { estate: 'Digital Bank 2027', requestedBy: 'architect@redbank.ae' },
    awaiting: {
        type: 'approval',
        requestId: 'req-2',
        context: 'Domain assignment: 1 bounded context(s) of "Digital Bank 2027" have no owning domain: "Mobile Channel".',
        riskLevel: 'HIGH',
        agentId: 'temporal-orchestrator',
        requestedAt: '2026-09-29T08:00:02.000Z',
        metadata: { kind: 'domain-assignment', workflowId: 'wf-1', subject: 'Digital Bank 2027', unmapped: ['Mobile Channel'], domains: ['cards', 'open-finance'] }
    },
    outputs: { proposeTopology: { boundedContexts: [{ name: 'Card Issuing', domain: 'cards' }, { name: 'Mobile Channel' }] } },
    history: [
        { at: '2026-09-29T08:00:00.000Z', event: 'started' },
        { at: '2026-09-29T08:00:00.500Z', step: 'proposeTopology', event: 'step-started' },
        { at: '2026-09-29T08:00:01.000Z', step: 'proposeTopology', event: 'step-completed' },
        { at: '2026-09-29T08:00:01.000Z', step: 'assignDomains', event: 'step-started' },
        { at: '2026-09-29T08:00:02.000Z', step: 'assignDomains', event: 'suspended', detail: 'approval:req-2' }
    ],
    createdAt: '2026-09-29T08:00:00.000Z',
    updatedAt: '2026-09-29T08:00:02.000Z'
};

const completedState: WorkflowStateLike = {
    workflowId: 'wf-0',
    workflow: 'Develop_Domain_Microservice',
    status: 'COMPLETED',
    currentStep: 5,
    input: { domain: 'cards' },
    outputs: {
        designService: { blueprint: { domain: 'cards', design: { serviceName: 'card-issuing-service' } } },
        reviewDesign: { approval: { requestId: 'req-1', approved: true, approver: 'console:cab.chair@redbank.ae', decidedAt: '2026-09-29T07:30:00.000Z', evidence: { type: 'console-sso', verified: true } } }
    },
    history: [{ at: '2026-09-29T07:00:00.000Z', event: 'started' }, { at: '2026-09-29T07:31:00.000Z', event: 'completed' }],
    createdAt: '2026-09-29T07:00:00.000Z',
    updatedAt: '2026-09-29T07:31:00.000Z'
};

/** A fake orchestrator behind the console's service client: answers list/get from the states and records decisions. */
function fakeOrchestrator(states: WorkflowStateLike[]) {
    const calls: Array<{ method: string; path: string; body?: unknown; headers: Record<string, string> }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, path: url.pathname, body, headers: (init?.headers as Record<string, string>) ?? {} });
        const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
        if (method === 'GET' && url.pathname === '/v1/workflows') return json(200, { workflows: states.map(({ outputs: _o, history: _h, input: _i, ...summary }) => summary) });
        const one = /^\/v1\/workflows\/([^/]+)$/.exec(url.pathname);
        if (method === 'GET' && one) {
            const state = states.find((entry) => entry.workflowId === decodeURIComponent(one[1]));
            return state ? json(200, { workflowId: state.workflowId, summary: {}, state }) : json(404, { error: 'WORKFLOW_NOT_FOUND' });
        }
        const approval = /^\/v1\/approvals\/([^/]+)$/.exec(url.pathname);
        if (method === 'POST' && approval) {
            const requestId = decodeURIComponent(approval[1]);
            if (requestId === 'req-gone') return json(409, { error: 'WORKFLOW_CONFLICT', detail: 'already decided' });
            const state = states.find((entry) => entry.awaiting?.requestId === requestId);
            if (!state) return json(404, { error: 'UNKNOWN_APPROVAL' });
            return json(200, { workflowId: state.workflowId, requestId, status: 'RUNNING' });
        }
        const recover = /^\/v1\/workflows\/([^/]+)\/recover$/.exec(url.pathname);
        if (method === 'POST' && recover) return json(200, { workflowId: decodeURIComponent(recover[1]), state: { status: 'RUNNING' } });
        return json(404, { error: 'NOT_FOUND' });
    };
    return { calls, fetchImpl };
}

/** A fake fleet for the observation scrape: the orchestrator answers, the gateway is down. */
const fleetFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    if (url.host !== 'orchestrator:8082') throw new TypeError('fetch failed');
    if (url.pathname === '/healthz') return new Response(JSON.stringify({ status: 'ok', mode: 'mock' }), { status: 200 });
    return new Response('workflow_transitions_total{workflow="w",status="SUSPENDED"} 1\ninference_calls_total{agent="a",tier="local"} 3\n', { status: 200 });
};

function staticDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'console-public-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>RedBank Console</title><script src="app.js"></script>');
    writeFileSync(join(dir, 'app.js'), 'console.log("console");');
    writeFileSync(join(dir, 'secret.env'), 'TOKEN=nope');
    return dir;
}

describe('console server', () => {
    let server: Server;
    let base: string;
    let fake: ReturnType<typeof fakeOrchestrator>;
    const start = async (trustProxyAuth: boolean, mode = 'mock') => {
        fake = fakeOrchestrator([suspendedState, completedState]);
        const orchestrator = new ConsoleOrchestratorClient({ baseUrl: 'http://orchestrator:8082', serviceToken: TOKEN, fetchImpl: fake.fetchImpl });
        server = createConsoleServer({
            logger: silentLogger,
            orchestrator,
            targets: [
                { name: 'orchestrator', baseUrl: 'http://orchestrator:8082' },
                { name: 'gateway', baseUrl: 'http://gateway:8080' }
            ],
            identity: { userHeader: 'x-forwarded-user', trustProxyAuth, emailHeader: 'x-forwarded-email', developmentUser: 'dev.user' },
            mode,
            version: '2.4.0-test',
            publicDir: staticDir(),
            scrape: { fetchImpl: fleetFetch },
            now: () => new Date('2026-09-29T10:00:00Z')
        });
        base = `http://127.0.0.1:${await listen(server, 0)}`;
    };

    describe('in development (proxy header not trusted)', () => {
        before(() => start(false));
        after(() => closeServer(server));

        it('serves the static console, refuses files without a servable type and falls back to index for app routes', async () => {
            const index = await fetch(`${base}/`);
            assert.equal(index.status, 200);
            assert.match(index.headers.get('content-type') ?? '', /text\/html/);
            assert.match(await index.text(), /RedBank Console/);
            const script = await fetch(`${base}/app.js`);
            assert.match(script.headers.get('content-type') ?? '', /javascript/);
            assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
            const secret = await fetch(`${base}/secret.env`);
            assert.equal(secret.status, 404, 'unknown extensions are never served');
            const traversal = await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`);
            assert.notEqual(traversal.status, 200);
            const spa = await fetch(`${base}/approvals/req-2`);
            assert.equal(spa.status, 200);
            assert.match(spa.headers.get('content-type') ?? '', /text\/html/);
            const api404 = await fetch(`${base}/api/nope`);
            assert.equal(api404.status, 404, 'API paths never fall back to the page');
        });

        it('describes the session: the development user, unverified, with the mock-mode notice', async () => {
            const session = (await (await fetch(`${base}/api/session`)).json()) as Record<string, unknown>;
            assert.deepEqual(session.user, { id: 'dev.user', verified: false, source: 'development' });
            assert.equal(session.decisionsVerified, false);
            assert.equal(session.mode, 'mock');
            assert.match(String(session.notice), /Mock mode/);
            const labelled = (await (await fetch(`${base}/api/session`, { headers: { 'x-forwarded-user': 'cab.chair@redbank.ae' } })).json()) as { user: { id: string; verified: boolean; source: string } };
            assert.deepEqual(labelled.user, { id: 'cab.chair@redbank.ae', verified: false, source: 'header-untrusted' });
        });

        it('derives the HITL queue from the suspended workflows, with the shaped detail', async () => {
            const body = (await (await fetch(`${base}/api/approvals`)).json()) as { pending: Array<Record<string, unknown>>; count: number; takenAt: string };
            assert.equal(body.count, 1);
            assert.equal(body.takenAt, '2026-09-29T10:00:00.000Z');
            assert.equal(body.pending[0].requestId, 'req-2');
            assert.equal(body.pending[0].kind, 'domain-assignment');
            assert.equal(body.pending[0].subject, 'Digital Bank 2027');
            assert.deepEqual(body.pending[0].detail, { kind: 'domain-assignment', estate: 'Digital Bank 2027', unmapped: ['Mobile Channel'], domains: ['cards', 'open-finance'], mapped: [{ name: 'Card Issuing', domain: 'cards' }] });
            assert.ok(fake.calls.every((call) => call.headers.authorization === `Bearer ${TOKEN}`), 'every orchestrator call carries the service token');
            assert.ok(fake.calls.every((call) => call.headers['x-redbank-service'] === 'console-ui'));
        });

        it('lists the decisions already taken', async () => {
            const body = (await (await fetch(`${base}/api/decisions`)).json()) as { decisions: Array<Record<string, unknown>> };
            assert.equal(body.decisions.length, 1);
            assert.equal(body.decisions[0].requestId, 'req-1');
            assert.equal(body.decisions[0].subject, 'card-issuing-service');
            assert.deepEqual(body.decisions[0].evidence, { type: 'console-sso', verified: true });
        });

        it('refuses state changes without the same-origin header', async () => {
            const response = await fetch(`${base}/api/approvals/req-2/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approved: true }) });
            assert.equal(response.status, 403);
            assert.equal(((await response.json()) as { error: string }).error, 'FORBIDDEN');
            assert.ok(!fake.calls.some((call) => call.method === 'POST'), 'nothing reached the orchestrator');
        });

        it('delivers a decision as the signed-in user with console-sso evidence, composing domain assignments into the comment', async () => {
            const response = await fetch(`${base}/api/approvals/req-2/decision`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-requested-with': 'console', 'x-forwarded-user': 'cab.chair@redbank.ae' },
                body: JSON.stringify({ approved: true, comment: 'Agreed in CAB', assignments: [{ context: 'Mobile Channel', domain: 'open-finance' }] })
            });
            assert.equal(response.status, 200);
            const body = (await response.json()) as { workflowId: string; status: string; decision: Record<string, unknown> };
            assert.equal(body.workflowId, 'wf-1');
            assert.equal(body.status, 'RUNNING');
            const delivered = fake.calls.find((call) => call.method === 'POST' && call.path === '/v1/approvals/req-2');
            assert.ok(delivered);
            assert.deepEqual(delivered.body, {
                decision: {
                    requestId: 'req-2',
                    approved: true,
                    approver: 'console:cab.chair@redbank.ae',
                    decidedAt: '2026-09-29T10:00:00.000Z',
                    comment: 'Mobile Channel=open-finance\nAgreed in CAB',
                    evidence: { type: 'console-sso', verified: false }
                }
            });
        });

        it('maps orchestrator answers: unknown approval → 404, already decided → 409, bad body → 400', async () => {
            const headers = { 'content-type': 'application/json', 'x-requested-with': 'console' };
            const unknown = await fetch(`${base}/api/approvals/req-404/decision`, { method: 'POST', headers, body: JSON.stringify({ approved: false, comment: 'no' }) });
            assert.equal(unknown.status, 404);
            assert.equal(((await unknown.json()) as { error: string }).error, 'UNKNOWN_APPROVAL');
            const gone = await fetch(`${base}/api/approvals/req-gone/decision`, { method: 'POST', headers, body: JSON.stringify({ approved: false }) });
            assert.equal(gone.status, 409);
            assert.equal(((await gone.json()) as { error: string }).error, 'ALREADY_DECIDED');
            const bad = await fetch(`${base}/api/approvals/req-2/decision`, { method: 'POST', headers, body: JSON.stringify({ approved: 'yes' }) });
            assert.equal(bad.status, 400);
        });

        it('explores workflows: the list with a status breakdown, one state with its step timeline, 404 for unknown ids', async () => {
            const list = (await (await fetch(`${base}/api/workflows`)).json()) as { workflows: Array<{ workflowId: string }>; byStatus: Record<string, number> };
            assert.deepEqual(
                list.workflows.map((workflow) => workflow.workflowId),
                ['wf-1', 'wf-0'],
                'newest update first'
            );
            assert.deepEqual(list.byStatus, { SUSPENDED: 1, COMPLETED: 1 });
            assert.ok(!('outputs' in list.workflows[0]), 'summaries only');
            const one = (await (await fetch(`${base}/api/workflows/wf-1`)).json()) as { state: WorkflowStateLike; timeline: Array<Record<string, unknown>> };
            assert.equal(one.state.workflowId, 'wf-1');
            assert.deepEqual(
                one.timeline.map((row) => [row.step, row.outcome, row.durationMs]),
                [
                    ['proposeTopology', 'completed', 500],
                    ['assignDomains', 'suspended', undefined]
                ]
            );
            assert.equal((await fetch(`${base}/api/workflows/wf-404`)).status, 404);
        });

        it('recovers a workflow on request (same-origin header required)', async () => {
            assert.equal((await fetch(`${base}/api/workflows/wf-1/recover`, { method: 'POST' })).status, 403);
            const response = await fetch(`${base}/api/workflows/wf-1/recover`, { method: 'POST', headers: { 'x-requested-with': 'console' } });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { workflowId: 'wf-1', status: 'RUNNING' });
        });

        it('observes the fleet: up/down per service and the summarised figures', async () => {
            const body = (await (await fetch(`${base}/api/observation`)).json()) as { takenAt: string; services: Array<{ name: string; up: boolean }>; workflows: { transitions: Record<string, number> }; inference: { totalCalls: number } };
            assert.equal(body.takenAt, '2026-09-29T10:00:00.000Z');
            assert.deepEqual(body.services.map((service) => [service.name, service.up]), [
                ['orchestrator', true],
                ['gateway', false]
            ]);
            assert.deepEqual(body.workflows.transitions, { SUSPENDED: 1 });
            assert.equal(body.inference.totalCalls, 3);
        });

        it('reports an orchestrator outage as 502 with the cause, not as an anonymous 500', async () => {
            const down = new ConsoleOrchestratorClient({ baseUrl: 'http://orchestrator:8082', serviceToken: TOKEN, fetchImpl: async () => { throw new TypeError('fetch failed: ECONNREFUSED'); } });
            const isolated = createConsoleServer({ logger: silentLogger, orchestrator: down, targets: [], identity: { userHeader: 'x-forwarded-user', trustProxyAuth: false }, mode: 'mock', version: 't', publicDir: staticDir(), scrape: { fetchImpl: fleetFetch } });
            const port = await listen(isolated, 0);
            try {
                const response = await fetch(`http://127.0.0.1:${port}/api/approvals`);
                assert.equal(response.status, 502);
                const body = (await response.json()) as { error: string; detail?: string };
                assert.equal(body.error, 'ORCHESTRATOR_UNAVAILABLE');
                assert.match(body.detail ?? '', /not answering/);
                assert.equal((await fetch(`http://127.0.0.1:${port}/api/workflows`)).status, 502);
                assert.equal((await fetch(`http://127.0.0.1:${port}/api/observation`)).status, 200, 'observation does not depend on the orchestrator API');
            } finally {
                await closeServer(isolated);
            }
        });

        it('answers /healthz with the configuration summary', async () => {
            const body = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
            assert.equal(body.status, 'ok');
            assert.equal(body.version, '2.4.0-test');
            assert.deepEqual(body.targets, ['orchestrator', 'gateway']);
            assert.equal(body.trustProxyAuth, 'false');
        });
    });

    describe('behind an identity-aware proxy (header trusted, live mode)', () => {
        before(() => start(true, 'live'));
        after(() => closeServer(server));

        it('has no user without the header and refuses decisions with 401', async () => {
            const session = (await (await fetch(`${base}/api/session`)).json()) as { user: unknown; notice?: string };
            assert.equal(session.user, null);
            assert.match(String(session.notice), /unverified/);
            const denied = await fetch(`${base}/api/approvals/req-2/decision`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'console' }, body: JSON.stringify({ approved: true }) });
            assert.equal(denied.status, 401);
        });

        it('records verified console-sso evidence for the proxied identity', async () => {
            const session = (await (await fetch(`${base}/api/session`, { headers: { 'x-forwarded-user': 'cab.chair', 'x-forwarded-email': 'cab.chair@redbank.ae' } })).json()) as { user: Record<string, unknown>; decisionsVerified: boolean; notice?: string };
            assert.deepEqual(session.user, { id: 'cab.chair', email: 'cab.chair@redbank.ae', verified: true, source: 'proxy' });
            assert.equal(session.decisionsVerified, true);
            assert.equal(session.notice, undefined);
            const response = await fetch(`${base}/api/approvals/req-2/decision`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-requested-with': 'console', 'x-forwarded-user': 'cab.chair' },
                body: JSON.stringify({ approved: false, comment: 'Needs the PCI review first' })
            });
            assert.equal(response.status, 200);
            const delivered = fake.calls.find((call) => call.method === 'POST' && call.path === '/v1/approvals/req-2');
            assert.deepEqual((delivered?.body as { decision: Record<string, unknown> }).decision.evidence, { type: 'console-sso', verified: true });
            assert.equal((delivered?.body as { decision: Record<string, unknown> }).decision.approver, 'console:cab.chair');
            assert.equal((delivered?.body as { decision: Record<string, unknown> }).decision.comment, 'Needs the PCI review first');
        });
    });
});

describe('resolveUser', () => {
    it('rejects header values that are not identities', () => {
        assert.equal(resolveUser({ 'x-forwarded-user': '<script>alert(1)</script>' }, { userHeader: 'x-forwarded-user', trustProxyAuth: true }), undefined);
        assert.deepEqual(resolveUser({ 'x-forwarded-user': 'a b' }, { userHeader: 'x-forwarded-user', trustProxyAuth: false, developmentUser: 'dev' }), { id: 'dev', verified: false, source: 'development' });
        assert.deepEqual(resolveUser({ 'x-forwarded-user': 'first.last+cab@redbank.ae' }, { userHeader: 'x-forwarded-user', trustProxyAuth: true }), { id: 'first.last+cab@redbank.ae', email: undefined, verified: true, source: 'proxy' });
    });
});

describe('timelineOf', () => {
    it('closes the in-flight step on workflow-level halts, counts retries and the time spent suspended', () => {
        const rows = timelineOf([
            { at: '2026-09-29T08:00:00.000Z', event: 'started' },
            { at: '2026-09-29T08:00:00.000Z', step: 'a', event: 'step-started' },
            { at: '2026-09-29T08:00:01.000Z', step: 'a', event: 'step-retried', detail: 'attempt 1/3 failed: timeout' },
            { at: '2026-09-29T08:00:03.000Z', step: 'a', event: 'step-completed' },
            { at: '2026-09-29T08:00:03.000Z', step: 'gate', event: 'step-started' },
            { at: '2026-09-29T08:00:04.000Z', step: 'gate', event: 'suspended', detail: 'approval:req-1' },
            { at: '2026-09-29T08:10:04.000Z', step: 'gate', event: 'resumed', detail: 'approval:approved' },
            { at: '2026-09-29T08:10:05.000Z', step: 'gate', event: 'step-completed' },
            { at: '2026-09-29T08:10:05.000Z', step: 'deploy', event: 'step-started' },
            { at: '2026-09-29T08:10:06.000Z', event: 'halted', detail: 'deploy: policy says no' }
        ]);
        assert.deepEqual(
            rows.map((row) => [row.step, row.outcome, row.durationMs, row.retries, row.waitedMs, row.detail]),
            [
                ['a', 'completed', 3000, 1, 0, 'attempt 1/3 failed: timeout'],
                ['gate', 'completed', 602000, 0, 600000, 'approval:approved'],
                ['deploy', 'halted', 1000, 0, 0, 'deploy: policy says no']
            ]
        );
    });

    it('leaves a suspended step open (no end, no duration)', () => {
        const rows = timelineOf([
            { at: '2026-09-29T08:00:00.000Z', step: 'gate', event: 'step-started' },
            { at: '2026-09-29T08:00:04.000Z', step: 'gate', event: 'suspended', detail: 'approval:req-1' }
        ]);
        assert.deepEqual(rows, [{ step: 'gate', startedAt: '2026-09-29T08:00:00.000Z', outcome: 'suspended', retries: 0, waitedMs: 0, detail: 'approval:req-1' }]);
    });
});
