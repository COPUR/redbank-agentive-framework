import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { describe, it } from 'node:test';
import { closeServer, createJsonServer, JsonRouter, listen } from './http/server';
// Loading the barrel registers every built-in instrumentation point on the process-wide registry.
import { metrics as globalRegistry, MetricsRegistry, silentLogger } from './index';

describe('MetricsRegistry', () => {
    it('renders counters, gauges and histograms in the Prometheus text format', () => {
        const registry = new MetricsRegistry();
        const requests = registry.counter('requests_total', 'Requests', ['route', 'status']);
        requests.inc({ route: '/a', status: 200 });
        requests.inc({ route: '/a', status: 200 }, 2);
        requests.inc({ route: '/b"quoted"', status: 500 });
        const depth = registry.gauge('queue_depth', 'Queue depth');
        registry.onCollect(() => depth.set({}, 7));
        const latency = registry.histogram('latency_seconds', 'Latency', ['route'], [0.1, 1]);
        latency.observe({ route: '/a' }, 0.05);
        latency.observe({ route: '/a' }, 0.5);
        latency.observe({ route: '/a' }, 3);

        const text = registry.render();
        assert.match(text, /# TYPE requests_total counter\nrequests_total\{route="\/a",status="200"\} 3\nrequests_total\{route="\/b\\"quoted\\"",status="500"\} 1/);
        assert.match(text, /# TYPE queue_depth gauge\nqueue_depth 7/);
        assert.match(text, /latency_seconds_bucket\{route="\/a",le="0.1"\} 1\nlatency_seconds_bucket\{route="\/a",le="1"\} 2\nlatency_seconds_bucket\{route="\/a",le="\+Inf"\} 3\nlatency_seconds_sum\{route="\/a"\} 3.55\nlatency_seconds_count\{route="\/a"\} 3/);
        assert.equal(registry.counter('requests_total', 'again', ['route', 'status']), requests, 'registering twice returns the same metric');
        assert.throws(() => registry.counter('bad name', 'x'));
        assert.throws(() => requests.inc({}, -1));
        assert.equal(requests.get({ route: '/a', status: 200 }), 3);
    });

    it('is served by every JSON server at /metrics and records request metrics', async () => {
        const registry = new MetricsRegistry();
        const router = new JsonRouter().get('/v1/things/:id', async () => ({ status: 200, body: { ok: true } }));
        const server: Server = createJsonServer({ router, logger: silentLogger, name: 'unit', metrics: registry });
        const base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
        try {
            await fetch(`${base}/v1/things/1`);
            await fetch(`${base}/v1/things/2`);
            await fetch(`${base}/nowhere`);
            const response = await fetch(`${base}/metrics`);
            assert.equal(response.status, 200);
            assert.match(response.headers.get('content-type') ?? '', /text\/plain; version=0\.0\.4/);
            const text = await response.text();
            assert.match(text, /http_requests_total\{service="unit",method="GET",route="\/v1\/things\/:id",status="200"\} 2/);
            assert.match(text, /http_requests_total\{service="unit",method="GET",route="unmatched",status="404"\} 1/);
            assert.match(text, /http_request_duration_seconds_count\{service="unit",method="GET",route="\/v1\/things\/:id"\} 2/);
            assert.doesNotMatch(text, /route="\/metrics"\} \d+\n.*duration/, 'scrapes are counted but not timed');

            const silent = createJsonServer({ router, logger: silentLogger, metrics: null });
            const silentBase = `http://127.0.0.1:${await listen(silent, 0, '127.0.0.1')}`;
            assert.equal((await fetch(`${silentBase}/metrics`)).status, 404, 'metrics can be disabled');
            await closeServer(silent);
        } finally {
            await closeServer(server);
        }
    });

    it('exposes the built-in instrumentation on the process-wide registry', async () => {
        const server = createJsonServer({ router: new JsonRouter(), logger: silentLogger, name: 'default-registry' });
        await closeServer(server);
        const text = globalRegistry.render();
        for (const name of ['inference_calls_total', 'inference_cost_usd_total', 'semantic_cache_hits_total', 'http_requests_total', 'http_request_duration_seconds', 'activity_executions_total']) {
            assert.match(text, new RegExp(`# TYPE ${name} `), `${name} registered`);
        }
    });
});
