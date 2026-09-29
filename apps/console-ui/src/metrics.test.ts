import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { histogramQuantile, observe, parsePrometheusText, scrapeService, sumBy, summarise, type MetricSample } from './metrics';

const EXPOSITION = `
# HELP inference_calls_total Model calls by agent and tier
# TYPE inference_calls_total counter
inference_calls_total{agent="agent4-governor",tier="local"} 12
inference_calls_total{agent="agent4-governor",tier="cloud"} 2
inference_calls_total{agent="agent2-topographer",tier="local"} 5
inference_cost_usd_total{agent="agent4-governor",tier="cloud"} 0.42
inference_prompt_tokens_total{tier="local",cached="yes"} 4000
inference_prompt_tokens_total{tier="local",cached="no"} 6000
inference_completion_tokens_total{tier="local"} 900
inference_escalations_total{from="local",to="cloud",reason="low-confidence"} 2
inference_cloud_requests_total{outcome="ok"} 2
semantic_cache_hits_total 7
semantic_cache_saved_usd_total 1.25
grounding_outcomes_total{outcome="grounded"} 9
grounding_outcomes_total{outcome="rejected"} 1
grounding_issues_total{check="vocabulary"} 3
vocabulary_canonical_lookups_total{outcome="hit"} 20
vocabulary_prompt_matches_count 4
vocabulary_prompt_matches_sum 10
workflow_transitions_total{workflow="Develop_Domain_Microservice",status="SUSPENDED"} 3
workflow_transitions_total{workflow="Develop_Domain_Microservice",status="COMPLETED"} 2
workflow_step_retries_total{workflow="x",step="y"} 1
activity_executions_total{outcome="completed"} 30
events_dead_lettered_total{topic="workflow.completed"} 1
killswitch_executions_total{neutralised="true"} 1
git_pull_requests_total{outcome="opened"} 2
http_requests_total{service="gateway",method="POST",route="/v1/intents",status="202"} 40
http_requests_total{service="gateway",method="POST",route="/v1/intents",status="503"} 2
http_requests_total{service="orchestrator",method="GET",route="/v1/workflows",status="200"} 15
inference_request_duration_seconds_bucket{tier="local",le="0.5"} 4
inference_request_duration_seconds_bucket{tier="local",le="1"} 10
inference_request_duration_seconds_bucket{tier="local",le="2.5"} 12
inference_request_duration_seconds_bucket{tier="local",le="+Inf"} 12
inference_request_duration_seconds_sum{tier="local"} 9.5
inference_request_duration_seconds_count{tier="local"} 12
weird_line_without_value
label_with_escapes{path="a\\"b\\\\c"} 1
gauge_with_timestamp 3 1700000000000
`;

describe('parsePrometheusText', () => {
    it('parses counters, gauges, labels, histogram buckets, +Inf and escaped label values; skips comments and junk', () => {
        const samples = parsePrometheusText(EXPOSITION);
        const calls = samples.filter((sample) => sample.name === 'inference_calls_total');
        assert.equal(calls.length, 3);
        assert.deepEqual(calls[0], { name: 'inference_calls_total', labels: { agent: 'agent4-governor', tier: 'local' }, value: 12 });
        const inf = samples.find((sample) => sample.name === 'inference_request_duration_seconds_bucket' && sample.labels.le === '+Inf');
        assert.equal(inf?.value, 12);
        assert.equal(samples.find((sample) => sample.name === 'label_with_escapes')?.labels.path, 'a"b\\c');
        assert.equal(samples.find((sample) => sample.name === 'gauge_with_timestamp')?.value, 3);
        assert.ok(!samples.some((sample) => sample.name === 'weird_line_without_value'));
        assert.ok(!samples.some((sample) => sample.name.startsWith('#')));
    });
});

describe('sumBy and histogramQuantile', () => {
    const samples = parsePrometheusText(EXPOSITION);

    it('sums by a label, with an optional filter, or into a single total', () => {
        assert.deepEqual(sumBy(samples, 'inference_calls_total', 'tier'), { local: 17, cloud: 2 });
        assert.deepEqual(sumBy(samples, 'inference_prompt_tokens_total', 'tier', { cached: 'yes' }), { local: 4000 });
        assert.deepEqual(sumBy(samples, 'semantic_cache_hits_total'), { total: 7 });
        assert.deepEqual(sumBy(samples, 'does_not_exist', 'tier'), {});
    });

    it('estimates quantiles linearly inside the cumulative bucket', () => {
        // 12 observations: 4 ≤ 0.5, 10 ≤ 1, 12 ≤ 2.5. p50 → rank 6 → inside (0.5, 1]: 0.5 + 0.5 * (6-4)/6
        const p50 = histogramQuantile(samples, 'inference_request_duration_seconds', 0.5, { tier: 'local' });
        assert.ok(p50 !== undefined && Math.abs(p50 - (0.5 + 0.5 * (2 / 6))) < 1e-9, `p50 was ${p50}`);
        // p95 → rank 11.4 → inside (1, 2.5]: 1 + 1.5 * (11.4-10)/2
        const p95 = histogramQuantile(samples, 'inference_request_duration_seconds', 0.95, { tier: 'local' });
        assert.ok(p95 !== undefined && Math.abs(p95 - (1 + 1.5 * 0.7)) < 1e-9, `p95 was ${p95}`);
        assert.equal(histogramQuantile(samples, 'inference_request_duration_seconds', 0.5, { tier: 'cloud' }), undefined, 'no buckets → undefined');
    });

    it('caps the estimate at the last finite bound when the quantile falls in the +Inf bucket', () => {
        const only: MetricSample[] = [
            { name: 'd_bucket', labels: { le: '1' }, value: 1 },
            { name: 'd_bucket', labels: { le: '+Inf' }, value: 10 }
        ];
        assert.equal(histogramQuantile(only, 'd', 0.99), 1);
    });
});

describe('summarise', () => {
    it('folds the fleet samples into the dashboard figures', () => {
        const samples = parsePrometheusText(EXPOSITION);
        const snapshot = summarise(samples, [], '2026-09-29T10:00:00.000Z');
        assert.equal(snapshot.takenAt, '2026-09-29T10:00:00.000Z');
        assert.deepEqual(
            snapshot.inference.tiers.map((tier) => [tier.tier, tier.calls, tier.costUsd, tier.promptTokens, tier.cachedPromptTokens, tier.completionTokens]),
            [
                ['cloud', 2, 0.42, 0, 0, 0],
                ['local', 17, 0, 10000, 4000, 900]
            ]
        );
        assert.equal(snapshot.inference.totalCalls, 19);
        assert.equal(snapshot.inference.totalCostUsd, 0.42);
        assert.equal(snapshot.inference.cacheHits, 7);
        assert.equal(snapshot.inference.cacheSavedUsd, 1.25);
        assert.deepEqual(snapshot.inference.escalations, [{ from: 'local', to: 'cloud', reason: 'low-confidence', count: 2 }]);
        assert.deepEqual(snapshot.inference.cloudRequests, { ok: 2 });
        assert.deepEqual(snapshot.grounding.outcomes, { grounded: 9, rejected: 1 });
        assert.deepEqual(snapshot.grounding.issuesByCheck, { vocabulary: 3 });
        assert.deepEqual(snapshot.vocabulary, { canonicalLookups: { hit: 20 }, promptMatches: { count: 4, sum: 10 } });
        assert.deepEqual(snapshot.workflows.transitions, { SUSPENDED: 3, COMPLETED: 2 });
        assert.equal(snapshot.workflows.stepRetries, 1);
        assert.deepEqual(snapshot.workflows.activities, { completed: 30 });
        assert.deepEqual(snapshot.events.deadLettered, { 'workflow.completed': 1 });
        assert.deepEqual(snapshot.killSwitch.executions, { true: 1 });
        assert.deepEqual(snapshot.git, { opened: 2 });
        assert.deepEqual(snapshot.http.requestsByService, { gateway: 42, orchestrator: 15 });
        assert.deepEqual(snapshot.http.errorsByService, { gateway: 2 });
        assert.ok(snapshot.inference.tiers[1].p95Seconds !== undefined && snapshot.inference.tiers[1].p95Seconds > 1);
    });

    it('is all zeros and empty maps when nothing was scraped', () => {
        const snapshot = summarise([], [], 'now');
        assert.deepEqual(snapshot.inference.tiers, []);
        assert.equal(snapshot.inference.totalCalls, 0);
        assert.deepEqual(snapshot.workflows.transitions, {});
        assert.equal(snapshot.workflows.activityP95Seconds, undefined);
    });
});

/** A fake fleet: `up` services answer /healthz and /metrics, others refuse the connection. */
function fakeFleet(up: Record<string, string>) {
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(String(input));
        const service = Object.keys(up).find((name) => url.host === `${name}:8080`);
        if (!service) throw new TypeError('fetch failed: ECONNREFUSED');
        if (url.pathname === '/healthz') return new Response(JSON.stringify({ status: 'ok', mode: 'mock', service }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (url.pathname === '/metrics') return new Response(up[service], { status: 200, headers: { 'content-type': 'text/plain' } });
        return new Response('not found', { status: 404 });
    };
    return fetchImpl;
}

describe('scrapeService and observe', () => {
    it('reports a service that does not answer as down, never throws', async () => {
        const snapshot = await scrapeService({ name: 'agent4', baseUrl: 'http://agent4:8080/' }, { fetchImpl: fakeFleet({}) });
        assert.equal(snapshot.up, false);
        assert.deepEqual(snapshot.samples, []);
        assert.match(snapshot.error ?? '', /ECONNREFUSED/);
        assert.equal(snapshot.baseUrl, 'http://agent4:8080', 'trailing slash removed');
    });

    it('scrapes every target concurrently, tags samples with the service and summarises', async () => {
        const fetchImpl = fakeFleet({
            gateway: 'http_requests_total{service="gateway",method="GET",route="/healthz",status="200"} 3\ngateway_intents_total{outcome="accepted"} 2\n',
            orchestrator: 'workflow_transitions_total{workflow="w",status="RUNNING"} 4\n'
        });
        const snapshot = await observe(
            [
                { name: 'gateway', baseUrl: 'http://gateway:8080' },
                { name: 'orchestrator', baseUrl: 'http://orchestrator:8080' },
                { name: 'agent4', baseUrl: 'http://agent4:8080' }
            ],
            { fetchImpl, now: () => new Date('2026-09-29T09:00:00Z') }
        );
        assert.equal(snapshot.takenAt, '2026-09-29T09:00:00.000Z');
        assert.deepEqual(snapshot.services.map((service) => [service.name, service.up]), [
            ['gateway', true],
            ['orchestrator', true],
            ['agent4', false]
        ]);
        assert.deepEqual(snapshot.services[0].health, { status: 'ok', mode: 'mock', service: 'gateway' });
        assert.deepEqual(snapshot.gateway.intents, { accepted: 2 });
        assert.deepEqual(snapshot.workflows.transitions, { RUNNING: 4 });
        assert.deepEqual(snapshot.http.requestsByService, { gateway: 3 }, 'keyed by the target name, not the process\'s own service label');
    });

    it('keys HTTP figures by the observed target even when the process reports another service name', async () => {
        const fetchImpl = fakeFleet({ agent4: 'http_requests_total{service="agent4-governor",method="POST",route="/v1/activities",status="200"} 9\nhttp_requests_total{service="agent4-governor",method="POST",route="/v1/activities",status="500"} 1\n' });
        const snapshot = await observe([{ name: 'agent4', baseUrl: 'http://agent4:8080' }], { fetchImpl });
        assert.deepEqual(snapshot.http.requestsByService, { agent4: 10 });
        assert.deepEqual(snapshot.http.errorsByService, { agent4: 1 });
    });

    it('treats a metrics endpoint that answers with an error as up-but-unscraped', async () => {
        const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
            const url = new URL(String(input));
            if (url.pathname === '/healthz') return new Response('{"status":"ok"}', { status: 200 });
            return new Response('no', { status: 500 });
        };
        const snapshot = await scrapeService({ name: 'x', baseUrl: 'http://x' }, { fetchImpl });
        assert.equal(snapshot.up, true);
        assert.deepEqual(snapshot.samples, []);
        assert.equal(snapshot.error, 'metrics: HTTP 500');
    });
});
