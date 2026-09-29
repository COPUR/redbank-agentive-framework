import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KafkaRestEventBus } from './kafka_rest_bus';

describe('KafkaRestEventBus', () => {
    it('publishes JSON records keyed for partitioning and consumes through a polled consumer instance', async () => {
        const calls: Array<{ method: string; path: string; headers: Record<string, string>; body: unknown }> = [];
        let polls = 0;
        const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = new URL(String(input));
            const method = init?.method ?? 'GET';
            calls.push({ method, path: url.pathname, headers: (init?.headers as Record<string, string>) ?? {}, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
            if (method === 'POST' && url.pathname === '/topics/redbank.cmdb.cdc') return json(200, { offsets: [{ partition: 0, offset: 7 }] });
            if (method === 'POST' && url.pathname === '/consumers/agent5-dora-redbank.cmdb.cdc') return json(200, { instance_id: 'i-1', base_uri: 'https://kafka-rest/consumers/agent5-dora-redbank.cmdb.cdc/instances/i-1' });
            if (method === 'POST' && url.pathname.endsWith('/subscription')) return new Response(null, { status: 204 });
            if (method === 'GET' && url.pathname.endsWith('/records')) {
                polls += 1;
                return json(200, polls === 1 ? [{ topic: 'redbank.cmdb.cdc', key: 'ORA-1', value: { id: 'e1', topic: 'redbank.cmdb.cdc', type: 'cmdb.component.changed', occurredAt: 'now', producer: 'cmdb', key: 'ORA-1', payload: { component: 'ORA-1' } }, partition: 0, offset: 7 }] : []);
            }
            if (method === 'DELETE') return new Response(null, { status: 204 });
            return json(404, { error: 'NOT_FOUND' });
        };
        const bus = new KafkaRestEventBus({ baseUrl: 'https://kafka-rest', producer: 'agent5-dora', token: 'svc:pw', fetchImpl, pollIntervalMs: 1, now: () => new Date('2026-09-28T00:00:00Z') });

        const published = await bus.publish('redbank.cmdb.cdc', 'cmdb.component.changed', { component: 'ORA-1' }, { key: 'ORA-1' });
        assert.equal(published.producer, 'agent5-dora');
        assert.equal(calls[0].headers['content-type'], 'application/vnd.kafka.json.v2+json');
        assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from('svc:pw').toString('base64')}`);
        assert.deepEqual((calls[0].body as { records: Array<{ key: string }> }).records[0].key, 'ORA-1');

        const received: unknown[] = [];
        const unsubscribe = await bus.subscribe('redbank.cmdb.cdc', async (event) => void received.push(event));
        for (let attempt = 0; attempt < 50 && received.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(received.length, 1);
        assert.deepEqual((received[0] as { payload: unknown }).payload, { component: 'ORA-1' });
        assert.equal((received[0] as { key: string }).key, 'ORA-1');
        unsubscribe();
        await bus.close();
        assert.ok(calls.some((call) => call.method === 'DELETE' && call.path.endsWith('/instances/i-1')), 'consumer instance released');
        await assert.rejects(bus.publish('t', 'x', {}), /closed/);
    });
});
