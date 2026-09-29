import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { ActivityExecutionError, ConfigError } from '../errors';
import { silentLogger } from '../logger';
import { ActivityRegistry, CompositeActivityExecutor, LocalActivityExecutor, halted, suspended, type ActivityContext } from '../ports/activities';
import { HttpActivityInvoker, parseAgentEndpoints } from './activity_client';
import { createActivityServer } from './activity_server';
import { closeServer, listen } from './server';
import { ServiceAuth } from './service_auth';

const TOKEN = 'activity-test-token-0123456789';
const ctx = (step: string, input: unknown, workflowId = 'wf-1'): ActivityContext => ({ workflowId, step, input, outputs: {} });

describe('ActivityRegistry and local executors', () => {
    it('namespaces names, rejects duplicates and malformed names, and normalises results', async () => {
        const registry = new ActivityRegistry('agent1').add('ingest', async () => ({ ok: true })).add('agent1.other', async () => halted('no'));
        assert.deepEqual(registry.names(), ['agent1.ingest', 'agent1.other']);
        assert.throws(() => registry.add('ingest', async () => 1), /already registered/);
        assert.throws(() => new ActivityRegistry().add('no-namespace', async () => 1), /Invalid activity name/);
        assert.throws(() => new ActivityRegistry('Agent1').add('x', async () => 1), /Invalid activity name/);

        const local = new LocalActivityExecutor(registry);
        assert.ok(local.has('agent1.ingest'));
        assert.ok(!local.has('agent2.ingest'));
        assert.deepEqual(await local.execute('agent1.ingest', ctx('s', {})), { kind: 'completed', output: { ok: true } });
        assert.deepEqual(await local.execute('agent1.other', ctx('s', {})), { kind: 'halted', reason: 'no' });
        await assert.rejects(local.execute('agent9.x', ctx('s', {})), /No local activity/);

        const composite = new CompositeActivityExecutor([new LocalActivityExecutor({ 'hitl.ask': async () => 'asked' }), local]);
        assert.ok(composite.has('hitl.ask') && composite.has('agent1.ingest'));
        assert.deepEqual(await composite.execute('hitl.ask', ctx('s', {})), { kind: 'completed', output: 'asked' });
        await assert.rejects(composite.execute('agent7.x', ctx('s', {})), /No executor serves/);
        assert.equal(composite.describe().length, 3);
    });
});

describe('activity server + HTTP invoker', () => {
    let server: Server;
    let base = '';
    const InputSchema = z.object({ amount: z.number().positive() });

    before(async () => {
        const activities = new ActivityRegistry('agent9')
            .add('double', async (call) => ({ doubled: InputSchema.parse(call.input).amount * 2, seen: call.outputs }))
            .add('approve', async (call) => suspended({ type: 'approval', requestId: `req-${call.workflowId}`, context: 'sign off', riskLevel: 'HIGH' }))
            .add('crash', async () => {
                throw new Error('inference endpoint down');
            });
        server = createActivityServer({ activities, logger: silentLogger, auth: new ServiceAuth({ token: TOKEN }), agentId: 'agent9-test', describe: () => ({ mode: 'mock' }) });
        base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
    });
    after(() => closeServer(server));

    it('advertises its activities on /healthz without authentication', async () => {
        const response = await fetch(`${base}/healthz`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: 'ok', agentId: 'agent9-test', activities: ['agent9.approve', 'agent9.crash', 'agent9.double'], mode: 'mock' });
    });

    it('executes activities for authenticated callers and returns typed results', async () => {
        const invoker = new HttpActivityInvoker({ endpoints: { agent9: base }, serviceToken: TOKEN, serviceName: 'orchestrator-test', retries: 0 });
        assert.ok(invoker.has('agent9.double'));
        assert.ok(!invoker.has('agent1.ingest'));
        assert.deepEqual(invoker.describe(), [`agent9.* → ${base}`]);

        const doubled = await invoker.execute('agent9.double', { workflowId: 'wf-7', step: 'calc', input: { amount: 21 }, outputs: { previous: 1 } });
        assert.deepEqual(doubled, { kind: 'completed', output: { doubled: 42, seen: { previous: 1 } } });

        const approval = await invoker.execute('agent9.approve', ctx('gate', {}, 'wf-7'));
        assert.deepEqual(approval, { kind: 'suspended', awaiting: { type: 'approval', requestId: 'req-wf-7', context: 'sign off', riskLevel: 'HIGH' } });
    });

    it('maps failures: 401 without token, 404 unknown activity, 422 contract violation, 500 activity error', async () => {
        const anonymous = await fetch(`${base}/v1/activities/agent9.double`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ctx('s', { amount: 1 })) });
        assert.equal(anonymous.status, 401);

        const invoker = new HttpActivityInvoker({ endpoints: { agent9: base }, serviceToken: TOKEN, retries: 0 });
        await assert.rejects(invoker.execute('agent9.unknown', ctx('s', {})), (error: unknown) => error instanceof ActivityExecutionError && !error.retryable && /UNKNOWN_ACTIVITY/.test(error.message));
        await assert.rejects(invoker.execute('agent9.double', ctx('s', { amount: -1 })), (error: unknown) => error instanceof ActivityExecutionError && !error.retryable && error.status === 422 && /amount: .*\[ACTIVITY_INPUT_INVALID\]/.test(error.message));
        await assert.rejects(invoker.execute('agent9.crash', ctx('s', {})), (error: unknown) => error instanceof ActivityExecutionError && error.retryable && error.status === 500 && /inference endpoint down \[ACTIVITY_FAILED\]/.test(error.message));
        await assert.rejects(invoker.execute('agent1.x', ctx('s', {})), /No worker endpoint configured/);

        const badToken = new HttpActivityInvoker({ endpoints: { agent9: base }, serviceToken: 'not-the-right-token-1234', retries: 0 });
        await assert.rejects(badToken.execute('agent9.double', ctx('s', { amount: 1 })), /SERVICE_TOKEN_INVALID/);
    });

    it('retries a failed activity call (activities are idempotent by contract)', async () => {
        let calls = 0;
        const invoker = new HttpActivityInvoker({
            endpoints: { agent9: base },
            serviceToken: TOKEN,
            retries: 2,
            fetchImpl: async (input, init) => {
                calls += 1;
                if (calls === 1) throw new Error('socket hang up');
                return fetch(input, init);
            }
        });
        assert.equal((await invoker.execute('agent9.double', ctx('s', { amount: 2 }))).kind, 'completed');
        assert.equal(calls, 2);
    });
});

describe('parseAgentEndpoints', () => {
    it('parses namespace=url pairs and rejects malformed entries', () => {
        assert.deepEqual(parseAgentEndpoints(undefined), {});
        assert.deepEqual(parseAgentEndpoints(' '), {});
        assert.deepEqual(parseAgentEndpoints('agent1=http://a:8081/, agent2=https://b.example/base/'), { agent1: 'http://a:8081', agent2: 'https://b.example/base' });
        assert.throws(() => parseAgentEndpoints('agent1'), ConfigError);
        assert.throws(() => parseAgentEndpoints('Agent1=http://a'), ConfigError);
        assert.throws(() => parseAgentEndpoints('agent1=ftp://a'), ConfigError);
        assert.throws(() => parseAgentEndpoints('agent1=http://a,agent1=http://b'), ConfigError);
    });
});
