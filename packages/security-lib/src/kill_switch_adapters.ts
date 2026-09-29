import type { FetchLike, Logger, SqlExecutor } from '@redbank/shared-core';
import { JsonHttpClient, RemoteCallError } from '@redbank/shared-core';
import type { EventSeverer, IdentityRevoker, MemoryFreezer, StepOutcome, WorkloadController } from './kill_switch';

/**
 * Live kill-switch adapters. Each one talks to the platform's own API with an
 * injected `fetch` (so tests use a fake server) and reports exactly what it did.
 * None of them retries silently into "ok": a refused call is a failed step.
 */

// ---------------------------------------------------------------------------
// Kubernetes: scale the workload to zero
// ---------------------------------------------------------------------------
export interface KubernetesOptions {
    /** API server, e.g. https://kubernetes.default.svc (in-cluster) */
    apiUrl: string;
    /** Service-account token (in-cluster: /var/run/secrets/kubernetes.io/serviceaccount/token). */
    token: string;
    defaultNamespace?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

export class KubernetesWorkloadController implements WorkloadController {
    readonly name = 'kubernetes';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: KubernetesOptions) {
        this.client = new JsonHttpClient({ baseUrl: options.apiUrl, headers: { authorization: `Bearer ${options.token}` }, timeoutMs: 10_000, retries: 1, fetchImpl: options.fetchImpl });
    }

    async scaleToZero(workload: string, namespace = this.options.defaultNamespace ?? 'agents'): Promise<StepOutcome> {
        const path = `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(workload)}/scale`;
        const scaled = await this.client.request('PATCH', path, JSON.stringify({ spec: { replicas: 0 } }), undefined, 'application/merge-patch+json');
        const replicas = (scaled as { spec?: { replicas?: number } })?.spec?.replicas;
        if (replicas !== 0) throw new Error(`API server accepted the patch but reports ${replicas ?? 'unknown'} replicas`);
        return { status: 'ok', detail: `deployment.apps/${workload} scaled to 0 in namespace ${namespace}` };
    }
}

// ---------------------------------------------------------------------------
// Istio: deny the SPIFFE identity mesh-wide
// ---------------------------------------------------------------------------
export interface IstioOptions extends KubernetesOptions {
    /** Namespace the deny policy is created in; the root namespace applies it mesh-wide (default istio-system). */
    policyNamespace?: string;
}

export class IstioIdentityRevoker implements IdentityRevoker {
    readonly name = 'istio';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: IstioOptions) {
        this.client = new JsonHttpClient({ baseUrl: options.apiUrl, headers: { authorization: `Bearer ${options.token}` }, timeoutMs: 10_000, retries: 1, fetchImpl: options.fetchImpl });
    }

    /**
     * Creates (or updates) an `AuthorizationPolicy` with `action: DENY` for the
     * principal, so every mTLS peer rejects the workload immediately; SVID
     * rotation cannot help it because the identity itself is denied.
     */
    async revoke(spiffeId: string): Promise<StepOutcome> {
        const principal = spiffeId.replace(/^spiffe:\/\//, '');
        const namespace = this.options.policyNamespace ?? 'istio-system';
        const name = `killswitch-${principal.split('/').pop()?.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 63);
        const policy = {
            apiVersion: 'security.istio.io/v1',
            kind: 'AuthorizationPolicy',
            metadata: { name, namespace, labels: { 'redbank.ae/kill-switch': 'true' } },
            spec: { action: 'DENY', rules: [{ from: [{ source: { principals: [principal] } }] }] }
        };
        const base = `/apis/security.istio.io/v1/namespaces/${encodeURIComponent(namespace)}/authorizationpolicies`;
        try {
            await this.client.post(base, policy);
        } catch (error) {
            if (!(error instanceof RemoteCallError && error.status === 409)) throw error;
            await this.client.request('PUT', `${base}/${name}`, policy);
        }
        return { status: 'ok', detail: `AuthorizationPolicy ${namespace}/${name} DENY for ${principal}` };
    }
}

// ---------------------------------------------------------------------------
// Kafka (REST admin, Confluent-style v3 API): revoke ACLs and delete consumer groups
// ---------------------------------------------------------------------------
export interface KafkaRestAdminOptions {
    /** e.g. https://kafka-rest.redbank.local */
    baseUrl: string;
    clusterId: string;
    /** `user:password` basic auth or a bearer token. */
    token?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

export class KafkaRestAdminSeverer implements EventSeverer {
    readonly name = 'kafka-rest-admin';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: KafkaRestAdminOptions) {
        const headers: Record<string, string> = {};
        if (options.token) headers.authorization = options.token.includes(':') ? `Basic ${Buffer.from(options.token, 'utf8').toString('base64')}` : `Bearer ${options.token}`;
        this.client = new JsonHttpClient({ baseUrl: options.baseUrl, headers, timeoutMs: 10_000, retries: 1, fetchImpl: options.fetchImpl });
    }

    /** Deletes every ACL granted to the agent's principal and its consumer groups. */
    async sever(agentId: string): Promise<StepOutcome> {
        const cluster = encodeURIComponent(this.options.clusterId);
        const principal = encodeURIComponent(`User:${agentId}`);
        const deleted = await this.client.request('DELETE', `/v3/clusters/${cluster}/acls?principal=${principal}`);
        const groups = await this.client.get(`/v3/clusters/${cluster}/consumer-groups`);
        const owned = ((groups as { data?: Array<{ consumer_group_id: string }> })?.data ?? []).filter((group) => group.consumer_group_id.startsWith(agentId));
        for (const group of owned) await this.client.request('DELETE', `/v3/clusters/${cluster}/consumer-groups/${encodeURIComponent(group.consumer_group_id)}`);
        const acls = (deleted as { data?: unknown[] })?.data?.length ?? 0;
        return { status: 'ok', detail: `${acls} ACL(s) revoked for User:${agentId}; ${owned.length} consumer group(s) deleted` };
    }
}

// ---------------------------------------------------------------------------
// pgvector: freeze the agent's memory namespace
// ---------------------------------------------------------------------------
export interface PgVectorFreezerOptions {
    sql: SqlExecutor;
    table?: string;
    logger?: Logger;
}

/**
 * Marks every cache/memory row of the agent as frozen and records the freeze in
 * `memory_freezes`, which the store checks before writing (see migration 003).
 */
export class PgVectorMemoryFreezer implements MemoryFreezer {
    readonly name = 'pgvector';

    constructor(private readonly options: PgVectorFreezerOptions) {}

    async freeze(agentId: string): Promise<StepOutcome> {
        const table = this.options.table ?? 'semantic_cache';
        await this.options.sql(`INSERT INTO memory_freezes (agent_id, frozen_at, reason) VALUES ($1, now(), $2) ON CONFLICT (agent_id) DO UPDATE SET frozen_at = now(), reason = EXCLUDED.reason`, [agentId, 'kill-switch']);
        const result = await this.options.sql<{ count: string | number }>(`SELECT count(*) AS count FROM ${table} WHERE namespace LIKE $1`, [`${agentId}:%`]);
        const rows = Number(result.rows[0]?.count ?? 0);
        return { status: 'ok', detail: `namespace ${agentId}:* frozen (audit-only); ${rows} cached row(s) preserved` };
    }
}
