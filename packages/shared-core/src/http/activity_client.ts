import type { FetchLike } from '../adapters/llm/openai_compatible';
import { ConfigError } from '../errors';
import type { Logger } from '../logger';
import { ActivityCallResponseSchema, activityNamespace, type ActivityContext, type ActivityExecutor, type ActivityResult } from '../ports/activities';
import { JsonHttpClient } from './client';
import { ActivityExecutionError } from '../errors';
import { RemoteCallError } from './errors';

export interface HttpActivityInvokerOptions {
    /** Activity namespace → worker base URL, e.g. `{ agent4: 'http://agent4-governor:8081' }`. */
    endpoints: Record<string, string>;
    serviceToken: string;
    serviceName?: string;
    /** Per-call timeout (an activity may run several inference calls). Default 120 s. */
    timeoutMs?: number;
    /** Retries for retryable failures (transport, 5xx, 429). Default 2. */
    retries?: number;
    fetchImpl?: FetchLike;
    logger?: Logger;
}

/**
 * `ActivityExecutor` that runs activities on remote workers over the interim
 * HTTP transport. The namespace of the activity name selects the worker
 * (`agent4.assess` → the `agent4` endpoint).
 */
export class HttpActivityInvoker implements ActivityExecutor {
    readonly name = 'http-activities';
    private readonly clients = new Map<string, JsonHttpClient>();

    constructor(private readonly options: HttpActivityInvokerOptions) {
        for (const [namespace, baseUrl] of Object.entries(options.endpoints)) {
            this.clients.set(
                namespace,
                new JsonHttpClient({
                    baseUrl,
                    serviceToken: options.serviceToken,
                    serviceName: options.serviceName ?? 'temporal-orchestrator',
                    timeoutMs: options.timeoutMs ?? 120_000,
                    retries: options.retries ?? 2,
                    fetchImpl: options.fetchImpl
                })
            );
        }
    }

    has(activityName: string): boolean {
        return this.clients.has(activityNamespace(activityName));
    }

    async execute(activityName: string, ctx: ActivityContext): Promise<ActivityResult> {
        const namespace = activityNamespace(activityName);
        const client = this.clients.get(namespace);
        if (!client) throw new Error(`No worker endpoint configured for activity '${activityName}' (namespace '${namespace}')`);
        this.options.logger?.debug(`[Activity] ${activityName} → ${this.options.endpoints[namespace]} (workflow ${ctx.workflowId}, step ${ctx.step})`);
        try {
            const response = await client.post(
                `/v1/activities/${encodeURIComponent(activityName)}`,
                { workflowId: ctx.workflowId, step: ctx.step, input: ctx.input, outputs: ctx.outputs },
                ActivityCallResponseSchema
            );
            this.options.logger?.debug(`[Activity] ${activityName} → ${response.result.kind} (${response.durationMs} ms on ${response.agentId ?? namespace})`);
            return response.result;
        } catch (error) {
            if (error instanceof RemoteCallError) {
                // 422 (input rejected by the worker) and 404 (activity not served) are final; 5xx, 429 and transport failures are retryable.
                const final = error.status === 422 || error.status === 404 || error.status === 401 || error.status === 403;
                throw new ActivityExecutionError(activityName, `${activityName} on ${namespace}: ${error.detail ?? error.message}${error.code ? ` [${error.code}]` : ''}`, {
                    retryable: !final && error.retryable,
                    status: error.status,
                    cause: error
                });
            }
            throw error;
        }
    }

    describe(): string[] {
        return Array.from(this.clients.keys()).map((namespace) => `${namespace}.* → ${this.options.endpoints[namespace]}`);
    }
}

/**
 * Parses `AGENT_ENDPOINTS`: a comma-separated list of `<namespace>=<baseUrl>`
 * pairs, e.g. `agent4=http://agent4-governor:8081,agent5=http://agent5-dora:8081`.
 */
export function parseAgentEndpoints(spec: string | undefined): Record<string, string> {
    const endpoints: Record<string, string> = {};
    if (!spec || spec.trim() === '') return endpoints;
    for (const entry of spec.split(',')) {
        const trimmed = entry.trim();
        if (trimmed === '') continue;
        const separator = trimmed.indexOf('=');
        if (separator <= 0) throw new ConfigError(`AGENT_ENDPOINTS entry '${trimmed}' is not <namespace>=<url>`);
        const namespace = trimmed.slice(0, separator).trim();
        const url = trimmed.slice(separator + 1).trim();
        if (!/^[a-z][a-z0-9-]*$/.test(namespace)) throw new ConfigError(`AGENT_ENDPOINTS namespace '${namespace}' is invalid`);
        try {
            const parsed = new URL(url);
            if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol');
        } catch {
            throw new ConfigError(`AGENT_ENDPOINTS url for '${namespace}' is invalid: ${url}`);
        }
        if (endpoints[namespace]) throw new ConfigError(`AGENT_ENDPOINTS lists '${namespace}' twice`);
        endpoints[namespace] = url.replace(/\/+$/, '');
    }
    return endpoints;
}
