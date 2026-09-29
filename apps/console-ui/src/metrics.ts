import type { FetchLike, Logger } from '@redbank/shared-core';

/**
 * Observation: one snapshot of the fleet, assembled from every service's
 * `/healthz` and `/metrics` (Prometheus text exposition). The console backend
 * scrapes on demand — the dashboard polls this endpoint, so the freshness a
 * reader sees is the freshness of the scrape; Prometheus itself is the system of
 * record for history.
 */
export interface MetricSample {
    name: string;
    labels: Record<string, string>;
    value: number;
}

export interface ServiceTarget {
    /** `gateway`, `orchestrator`, or the activity namespace (`agent4`, `cards`). */
    name: string;
    baseUrl: string;
}

export interface ServiceSnapshot {
    name: string;
    baseUrl: string;
    up: boolean;
    /** The `/healthz` body (mode, adapters, version, circuit, escalation …), strings only. */
    health: Record<string, unknown>;
    /** Parsed samples of `/metrics`. */
    samples: MetricSample[];
    error?: string;
    latencyMs: number;
}

export interface TierFigures {
    tier: string;
    calls: number;
    costUsd: number;
    promptTokens: number;
    cachedPromptTokens: number;
    completionTokens: number;
    /** Estimated from the duration histogram (seconds). */
    p50Seconds?: number;
    p95Seconds?: number;
}

export interface ObservationSnapshot {
    takenAt: string;
    services: ServiceSnapshot[];
    inference: {
        tiers: TierFigures[];
        totalCalls: number;
        totalCostUsd: number;
        cacheHits: number;
        cacheSavedUsd: number;
        escalations: Array<{ from: string; to: string; reason: string; count: number }>;
        cloudRequests: Record<string, number>;
        circuitEvents: Record<string, number>;
    };
    grounding: {
        outcomes: Record<string, number>;
        issuesByCheck: Record<string, number>;
    };
    vocabulary: {
        canonicalLookups: Record<string, number>;
        promptMatches: { count: number; sum: number };
    };
    gateway: {
        intents: Record<string, number>;
        approvals: Record<string, number>;
        rateLimited: Record<string, number>;
        webhooks: Record<string, number>;
    };
    workflows: {
        /** Transitions by resulting status (RUNNING, SUSPENDED, COMPLETED, HALTED, FAILED). */
        transitions: Record<string, number>;
        signals: Record<string, number>;
        stepRetries: number;
        activities: Record<string, number>;
        activityP95Seconds?: number;
    };
    events: { deadLettered: Record<string, number> };
    killSwitch: { executions: Record<string, number>; steps: Record<string, number> };
    git: Record<string, number>;
    http: {
        requestsByService: Record<string, number>;
        errorsByService: Record<string, number>;
    };
}

/** Parses Prometheus text exposition (counters, gauges, histogram buckets/sums/counts). Comments and unknown lines are skipped. */
export function parsePrometheusText(text: string): MetricSample[] {
    const samples: MetricSample[] = [];
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^([A-Za-z_:][A-Za-z0-9_:]*)(\{[^}]*\})?\s+(-?[0-9.eE+-]+|NaN|\+Inf|-Inf)(?:\s+-?\d+)?$/.exec(line);
        if (!match) continue;
        const [, name, labelText, valueText] = match;
        const value = valueText === '+Inf' ? Number.POSITIVE_INFINITY : valueText === '-Inf' ? Number.NEGATIVE_INFINITY : Number(valueText);
        if (Number.isNaN(value)) continue;
        samples.push({ name, labels: parseLabels(labelText), value });
    }
    return samples;
}

function parseLabels(text: string | undefined): Record<string, string> {
    const labels: Record<string, string> = {};
    if (!text) return labels;
    const body = text.slice(1, -1);
    const pattern = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;
    for (const match of body.matchAll(pattern)) labels[match[1]] = match[2].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
    return labels;
}

/** Sum of every sample of `name` whose labels match `where`, grouped by the label `by` (or a single total). */
export function sumBy(samples: MetricSample[], name: string, by?: string, where: Record<string, string> = {}): Record<string, number> {
    const result: Record<string, number> = {};
    for (const sample of samples) {
        if (sample.name !== name) continue;
        if (Object.entries(where).some(([key, value]) => sample.labels[key] !== value)) continue;
        const key = by ? (sample.labels[by] ?? 'unknown') : 'total';
        result[key] = (result[key] ?? 0) + sample.value;
    }
    return result;
}

/** Quantile estimate from cumulative histogram buckets (`_bucket` samples with `le`), linear within the bucket. */
export function histogramQuantile(samples: MetricSample[], name: string, quantile: number, where: Record<string, string> = {}): number | undefined {
    const buckets = new Map<number, number>();
    for (const sample of samples) {
        if (sample.name !== `${name}_bucket`) continue;
        if (Object.entries(where).some(([key, value]) => sample.labels[key] !== value)) continue;
        const le = sample.labels.le === '+Inf' ? Number.POSITIVE_INFINITY : Number(sample.labels.le);
        if (Number.isNaN(le)) continue;
        buckets.set(le, (buckets.get(le) ?? 0) + sample.value);
    }
    const sorted = Array.from(buckets.entries()).sort(([a], [b]) => a - b);
    const total = sorted.at(-1)?.[1] ?? 0;
    if (total === 0) return undefined;
    const rank = quantile * total;
    let previousCount = 0;
    let previousBound = 0;
    for (const [bound, count] of sorted) {
        if (count >= rank) {
            if (!Number.isFinite(bound)) return previousBound;
            const within = count - previousCount;
            const fraction = within > 0 ? (rank - previousCount) / within : 1;
            return previousBound + (bound - previousBound) * fraction;
        }
        previousCount = count;
        previousBound = bound;
    }
    return previousBound;
}

export interface ScrapeOptions {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    logger?: Logger;
    now?: () => Date;
}

/** Scrapes one service: `/healthz` and `/metrics`; a service that does not answer is reported down, never thrown. */
export async function scrapeService(target: ServiceTarget, options: ScrapeOptions = {}): Promise<ServiceSnapshot> {
    const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    const timeoutMs = options.timeoutMs ?? 3_000;
    const started = Date.now();
    const base = target.baseUrl.replace(/\/+$/, '');
    try {
        const [healthResponse, metricsResponse] = await Promise.all([
            fetchImpl(`${base}/healthz`, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }),
            fetchImpl(`${base}/metrics`, { method: 'GET', headers: { accept: 'text/plain' }, signal: AbortSignal.timeout(timeoutMs) })
        ]);
        const health = healthResponse.ok ? ((await healthResponse.json().catch(() => ({}))) as Record<string, unknown>) : { status: `HTTP ${healthResponse.status}` };
        const samples = metricsResponse.ok ? parsePrometheusText(await metricsResponse.text()) : [];
        return { name: target.name, baseUrl: base, up: healthResponse.ok, health, samples, latencyMs: Date.now() - started, error: metricsResponse.ok ? undefined : `metrics: HTTP ${metricsResponse.status}` };
    } catch (error) {
        options.logger?.debug(`[Console] ${target.name} at ${base} did not answer: ${error instanceof Error ? error.message : String(error)}`);
        return { name: target.name, baseUrl: base, up: false, health: {}, samples: [], latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
    }
}

/** Scrapes every target concurrently and folds the samples into the dashboard's figures. */
export async function observe(targets: ServiceTarget[], options: ScrapeOptions = {}): Promise<ObservationSnapshot> {
    const services = await Promise.all(targets.map((target) => scrapeService(target, options)));
    const all = services.flatMap((service) => service.samples.map((sample) => ({ ...sample, labels: { ...sample.labels, __service: service.name } })));
    return summarise(all, services, (options.now?.() ?? new Date()).toISOString());
}

export function summarise(all: MetricSample[], services: ServiceSnapshot[], takenAt: string): ObservationSnapshot {
    const calls = sumBy(all, 'inference_calls_total', 'tier');
    const cost = sumBy(all, 'inference_cost_usd_total', 'tier');
    const prompt = sumBy(all, 'inference_prompt_tokens_total', 'tier');
    const cachedPrompt = sumBy(all, 'inference_prompt_tokens_total', 'tier', { cached: 'yes' });
    const completion = sumBy(all, 'inference_completion_tokens_total', 'tier');
    const tierNames = Array.from(new Set([...Object.keys(calls), ...Object.keys(cost), ...Object.keys(prompt)])).sort();
    const tiers: TierFigures[] = tierNames.map((tier) => ({
        tier,
        calls: calls[tier] ?? 0,
        costUsd: cost[tier] ?? 0,
        promptTokens: prompt[tier] ?? 0,
        cachedPromptTokens: cachedPrompt[tier] ?? 0,
        completionTokens: completion[tier] ?? 0,
        p50Seconds: histogramQuantile(all, 'inference_request_duration_seconds', 0.5, { tier }),
        p95Seconds: histogramQuantile(all, 'inference_request_duration_seconds', 0.95, { tier })
    }));
    const escalationMap = new Map<string, { from: string; to: string; reason: string; count: number }>();
    for (const sample of all) {
        if (sample.name !== 'inference_escalations_total') continue;
        const key = `${sample.labels.from}→${sample.labels.to}:${sample.labels.reason}`;
        const entry = escalationMap.get(key) ?? { from: sample.labels.from ?? '?', to: sample.labels.to ?? '?', reason: sample.labels.reason ?? '?', count: 0 };
        entry.count += sample.value;
        escalationMap.set(key, entry);
    }
    // HTTP figures are keyed by the observed target's name (the `__service` tag `observe` adds), so the
    // services table and the charts agree even when a process reports itself under another name.
    const serviceKey = (sample: MetricSample) => sample.labels.__service ?? sample.labels.service ?? 'unknown';
    const httpByService: Record<string, number> = {};
    const httpErrors: Record<string, number> = {};
    for (const sample of all) {
        if (sample.name !== 'http_requests_total') continue;
        httpByService[serviceKey(sample)] = (httpByService[serviceKey(sample)] ?? 0) + sample.value;
        if (Number(sample.labels.status) >= 500) httpErrors[serviceKey(sample)] = (httpErrors[serviceKey(sample)] ?? 0) + sample.value;
    }
    return {
        takenAt,
        services,
        inference: {
            tiers,
            totalCalls: Object.values(calls).reduce((sum, value) => sum + value, 0),
            totalCostUsd: Object.values(cost).reduce((sum, value) => sum + value, 0),
            cacheHits: sumBy(all, 'semantic_cache_hits_total').total ?? 0,
            cacheSavedUsd: sumBy(all, 'semantic_cache_saved_usd_total').total ?? 0,
            escalations: Array.from(escalationMap.values()).sort((a, b) => b.count - a.count),
            cloudRequests: sumBy(all, 'inference_cloud_requests_total', 'outcome'),
            circuitEvents: sumBy(all, 'inference_circuit_events_total', 'event')
        },
        grounding: {
            outcomes: sumBy(all, 'grounding_outcomes_total', 'outcome'),
            issuesByCheck: sumBy(all, 'grounding_issues_total', 'check')
        },
        vocabulary: {
            canonicalLookups: sumBy(all, 'vocabulary_canonical_lookups_total', 'outcome'),
            promptMatches: { count: sumBy(all, 'vocabulary_prompt_matches_count').total ?? 0, sum: sumBy(all, 'vocabulary_prompt_matches_sum').total ?? 0 }
        },
        gateway: {
            intents: sumBy(all, 'gateway_intents_total', 'outcome'),
            approvals: sumBy(all, 'gateway_approvals_total', 'outcome'),
            rateLimited: sumBy(all, 'gateway_rate_limited_total', 'scope'),
            webhooks: sumBy(all, 'jira_webhooks_total', 'outcome')
        },
        workflows: {
            transitions: sumBy(all, 'workflow_transitions_total', 'status'),
            signals: sumBy(all, 'workflow_signals_total', 'type'),
            stepRetries: sumBy(all, 'workflow_step_retries_total').total ?? 0,
            activities: sumBy(all, 'activity_executions_total', 'outcome'),
            activityP95Seconds: histogramQuantile(all, 'activity_duration_seconds', 0.95)
        },
        events: { deadLettered: sumBy(all, 'events_dead_lettered_total', 'topic') },
        killSwitch: { executions: sumBy(all, 'killswitch_executions_total', 'neutralised'), steps: sumBy(all, 'killswitch_steps_total', 'status') },
        git: sumBy(all, 'git_pull_requests_total', 'outcome'),
        http: { requestsByService: httpByService, errorsByService: httpErrors }
    };
}
