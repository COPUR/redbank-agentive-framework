import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntime, loadConfig, silentLogger, type SqlExecutor } from '@redbank/shared-core';
import { createSecurityRuntime } from './index';
import { KillSwitch } from './kill_switch';
import { IstioIdentityRevoker, KafkaRestAdminSeverer, KubernetesWorkloadController, PgVectorMemoryFreezer } from './kill_switch_adapters';

/** Records requests and answers from a script keyed by `METHOD pathname`. */
function fakeApi(script: Record<string, (body: unknown, url: URL) => { status: number; body?: unknown }>) {
    const calls: Array<{ method: string; path: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' && init.body !== '' ? JSON.parse(init.body) : undefined;
        calls.push({ method, path: url.pathname, headers: (init?.headers as Record<string, string>) ?? {}, body });
        const answer = script[`${method} ${url.pathname}`]?.(body, url) ?? { status: 404, body: { error: 'NOT_FOUND' } };
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
    };
    return { calls, fetchImpl };
}

describe('KubernetesWorkloadController', () => {
    it('scales the deployment to zero with a merge patch and a bearer token', async () => {
        const api = fakeApi({ 'PATCH /apis/apps/v1/namespaces/agents/deployments/agent2-topographer/scale': (body) => ({ status: 200, body: { spec: (body as { spec: unknown }).spec } }) });
        const controller = new KubernetesWorkloadController({ apiUrl: 'https://kubernetes.default.svc', token: 'sa-token', fetchImpl: api.fetchImpl });
        const outcome = await controller.scaleToZero('agent2-topographer', 'agents');
        assert.equal(outcome.status, 'ok');
        assert.match(outcome.detail, /scaled to 0 in namespace agents/);
        assert.equal(api.calls[0].headers.authorization, 'Bearer sa-token');
        assert.equal(api.calls[0].headers['content-type'], 'application/merge-patch+json');
        assert.deepEqual(api.calls[0].body, { spec: { replicas: 0 } });

        const stubborn = fakeApi({ 'PATCH /apis/apps/v1/namespaces/agents/deployments/x/scale': () => ({ status: 200, body: { spec: { replicas: 2 } } }) });
        await assert.rejects(new KubernetesWorkloadController({ apiUrl: 'https://k8s', token: 't', fetchImpl: stubborn.fetchImpl }).scaleToZero('x'), /reports 2 replicas/);
        const forbidden = fakeApi({ 'PATCH /apis/apps/v1/namespaces/agents/deployments/x/scale': () => ({ status: 403, body: { message: 'forbidden' } }) });
        await assert.rejects(new KubernetesWorkloadController({ apiUrl: 'https://k8s', token: 't', fetchImpl: forbidden.fetchImpl }).scaleToZero('x'), /HTTP 403/);
    });
});

describe('IstioIdentityRevoker', () => {
    it('creates a mesh-wide DENY AuthorizationPolicy for the principal, updating it when it exists', async () => {
        const api = fakeApi({
            'POST /apis/security.istio.io/v1/namespaces/istio-system/authorizationpolicies': () => ({ status: 201, body: {} })
        });
        const revoker = new IstioIdentityRevoker({ apiUrl: 'https://k8s', token: 't', fetchImpl: api.fetchImpl });
        const outcome = await revoker.revoke('spiffe://redbank.local/ns/agents/sa/topographer');
        assert.equal(outcome.status, 'ok');
        assert.match(outcome.detail, /istio-system\/killswitch-topographer DENY for redbank.local\/ns\/agents\/sa\/topographer/);
        const policy = api.calls[0].body as { spec: { action: string; rules: Array<{ from: Array<{ source: { principals: string[] } }> }> } };
        assert.equal(policy.spec.action, 'DENY');
        assert.deepEqual(policy.spec.rules[0].from[0].source.principals, ['redbank.local/ns/agents/sa/topographer']);

        const existing = fakeApi({
            'POST /apis/security.istio.io/v1/namespaces/istio-system/authorizationpolicies': () => ({ status: 409, body: { reason: 'AlreadyExists' } }),
            'PUT /apis/security.istio.io/v1/namespaces/istio-system/authorizationpolicies/killswitch-topographer': () => ({ status: 200, body: {} })
        });
        const again = await new IstioIdentityRevoker({ apiUrl: 'https://k8s', token: 't', fetchImpl: existing.fetchImpl }).revoke('spiffe://redbank.local/ns/agents/sa/topographer');
        assert.equal(again.status, 'ok');
        assert.deepEqual(existing.calls.map((call) => call.method), ['POST', 'PUT']);
    });
});

describe('KafkaRestAdminSeverer', () => {
    it('revokes the principal ACLs and deletes its consumer groups', async () => {
        const api = fakeApi({
            'DELETE /v3/clusters/lkc-1/acls': (_body, url) => ({ status: 200, body: { data: url.searchParams.get('principal') === 'User:agent2-topographer' ? [{}, {}, {}] : [] } }),
            'GET /v3/clusters/lkc-1/consumer-groups': () => ({ status: 200, body: { data: [{ consumer_group_id: 'agent2-topographer-cdc' }, { consumer_group_id: 'agent5-dora-cdc' }] } }),
            'DELETE /v3/clusters/lkc-1/consumer-groups/agent2-topographer-cdc': () => ({ status: 204 })
        });
        const severer = new KafkaRestAdminSeverer({ baseUrl: 'https://kafka-rest', clusterId: 'lkc-1', token: 'admin:secret', fetchImpl: api.fetchImpl });
        const outcome = await severer.sever('agent2-topographer');
        assert.equal(outcome.status, 'ok');
        assert.equal(outcome.detail, '3 ACL(s) revoked for User:agent2-topographer; 1 consumer group(s) deleted');
        assert.equal(api.calls[0].headers.authorization, `Basic ${Buffer.from('admin:secret').toString('base64')}`);
        assert.deepEqual(api.calls.map((call) => `${call.method} ${call.path}`), ['DELETE /v3/clusters/lkc-1/acls', 'GET /v3/clusters/lkc-1/consumer-groups', 'DELETE /v3/clusters/lkc-1/consumer-groups/agent2-topographer-cdc']);
    });
});

describe('PgVectorMemoryFreezer', () => {
    it('records the freeze and reports the preserved rows', async () => {
        const calls: Array<{ sql: string; params?: unknown[] }> = [];
        const sql: SqlExecutor = async <Row,>(statement: string, params?: unknown[]) => {
            calls.push({ sql: statement, params });
            return { rows: (/count\(\*\)/.test(statement) ? [{ count: '42' }] : []) as Row[] };
        };
        const outcome = await new PgVectorMemoryFreezer({ sql }).freeze('agent2-topographer');
        assert.equal(outcome.status, 'ok');
        assert.equal(outcome.detail, 'namespace agent2-topographer:* frozen (audit-only); 42 cached row(s) preserved');
        assert.match(calls[0].sql, /INSERT INTO memory_freezes/);
        assert.deepEqual(calls[0].params, ['agent2-topographer', 'kill-switch']);
        assert.deepEqual(calls[1].params, ['agent2-topographer:%']);
    });
});

describe('live kill switch composition', () => {
    it('wires the configured integrations and reports the rest as skipped', async () => {
        const api = fakeApi({
            'PATCH /apis/apps/v1/namespaces/agents/deployments/agent2-topographer/scale': () => ({ status: 200, body: { spec: { replicas: 0 } } }),
            'POST /apis/security.istio.io/v1/namespaces/istio-system/authorizationpolicies': () => ({ status: 201, body: {} })
        });
        const config = loadConfig({
            REDBANK_MODE: 'live',
            LOG_LEVEL: 'silent',
            INTERNAL_SERVICE_TOKEN: 'live-service-token-0123456789',
            KUBERNETES_API_URL: 'https://kubernetes.default.svc',
            KUBERNETES_TOKEN: 'sa-token'
        });
        const runtime = createRuntime(config, { fetchImpl: api.fetchImpl, logger: silentLogger });
        const security = createSecurityRuntime(runtime, { useLlmGuard: false });
        assert.equal(security.describe().killSwitch, 'istio, kubernetes, unconfigured-kafka-admin, unconfigured-pgvector');

        const report = await new KillSwitch({ ...securityAdapters(security.killSwitch), logger: silentLogger }).execute(
            { agentId: 'agent2-topographer', workload: 'agent2-topographer', namespace: 'agents', spiffeId: 'spiffe://redbank.local/ns/agents/sa/topographer' },
            'test',
            'agent3-scoper'
        );
        assert.equal(report.neutralised, true, 'identity revoked and workload scaled');
        assert.deepEqual(report.steps.map((step) => `${step.step}:${step.status}`), ['revoke-identity:ok', 'scale-to-zero:ok', 'sever-events:skipped', 'freeze-memory:skipped']);
        await runtime.close();
    });
});

function securityAdapters(killSwitch: KillSwitch): { identity: never; workload: never; events: never; memory: never } {
    // KillSwitch keeps its adapters private; reach them for the composition test only.
    const deps = (killSwitch as unknown as { deps: { identity: never; workload: never; events: never; memory: never } }).deps;
    return { identity: deps.identity, workload: deps.workload, events: deps.events, memory: deps.memory };
}
