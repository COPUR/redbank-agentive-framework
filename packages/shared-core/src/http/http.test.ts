import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { ConfigError } from '../errors';
import { silentLogger } from '../logger';
import { JsonHttpClient } from './client';
import { HttpError, RemoteCallError } from './errors';
import { closeServer, createJsonServer, JsonRouter, listen } from './server';
import { DEV_SERVICE_TOKEN, generateServiceToken, resolveServiceToken, ServiceAuth } from './service_auth';

describe('JsonRouter', () => {
    const router = new JsonRouter()
        .get('/healthz', async () => ({ status: 200, body: { ok: true } }))
        .get('/v1/workflows/:id', async (ctx) => ({ status: 200, body: { id: ctx.params.id } }))
        .post('/v1/workflows/:id/signals', async (ctx) => ({ status: 200, body: { id: ctx.params.id } }));

    it('matches paths with parameters and reports allowed methods', () => {
        const match = router.match('GET', '/v1/workflows/wf-1');
        assert.ok(match && 'params' in match);
        assert.deepEqual(match.params, { id: 'wf-1' });
        assert.ok(router.match('GET', '/v1/workflows/wf-1/'), 'trailing slash tolerated');
        const wrongMethod = router.match('DELETE', '/v1/workflows/wf-1');
        assert.deepEqual(wrongMethod, { allowed: ['GET'] });
        assert.deepEqual(router.match('GET', '/v1/workflows/wf-1/signals'), { allowed: ['POST'] });
        assert.equal(router.match('GET', '/v1/workflows/wf-1/nothing'), null);
        assert.equal(router.match('GET', '/v1/workflows/'), null, 'empty parameter never matches');
        assert.equal(router.match('GET', '/v1/workflows/a/b'), null, 'parameters do not span segments');
    });
});

describe('createJsonServer', () => {
    let server: Server;
    let base = '';
    const BodySchema = z.object({ name: z.string().min(1), count: z.number().int().optional() });

    before(async () => {
        const router = new JsonRouter()
            .get('/healthz', async () => ({ status: 200, body: { status: 'ok' } }))
            .post('/echo', async (ctx) => ({ status: 201, body: await ctx.readJson(BodySchema), headers: { 'x-request-id': ctx.requestId } }))
            .post('/raw', async (ctx) => ({ status: 200, body: { text: await ctx.readBody() } }))
            .get('/teapot', async () => {
                throw new HttpError(418, 'TEAPOT', 'short and stout', { extra: 1 });
            })
            .get('/boom', async () => {
                throw new Error('secret internal detail');
            })
            .get('/nothing', async () => ({ status: 204 }));
        server = createJsonServer({ router, logger: silentLogger, maxBodyBytes: 64, name: 'test' });
        base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
    });
    after(() => closeServer(server));

    const post = (path: string, body: string, headers: Record<string, string> = {}) =>
        fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

    it('serves routes, validates bodies and maps errors to uniform JSON', async () => {
        assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });

        const created = await post('/echo', JSON.stringify({ name: 'x', count: 2 }));
        assert.equal(created.status, 201);
        assert.match(created.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
        assert.deepEqual(await created.json(), { name: 'x', count: 2 });

        const invalid = await post('/echo', JSON.stringify({ name: '' }));
        assert.equal(invalid.status, 400);
        const invalidBody = (await invalid.json()) as { error: string; detail: string };
        assert.equal(invalidBody.error, 'VALIDATION_FAILED');
        assert.match(invalidBody.detail, /name:/);

        const malformed = await post('/echo', '{not json');
        assert.equal(malformed.status, 400);
        assert.equal(((await malformed.json()) as { error: string }).error, 'MALFORMED_JSON');

        const notFound = await fetch(`${base}/missing`);
        assert.equal(notFound.status, 404);
        const wrongMethod = await fetch(`${base}/echo`);
        assert.equal(wrongMethod.status, 405);
        assert.deepEqual(await wrongMethod.json(), { error: 'METHOD_NOT_ALLOWED', allowed: ['POST'] });

        const teapot = await fetch(`${base}/teapot`);
        assert.equal(teapot.status, 418);
        assert.deepEqual(await teapot.json(), { error: 'TEAPOT', detail: 'short and stout', extra: 1 });

        const boom = await fetch(`${base}/boom`);
        assert.equal(boom.status, 500);
        assert.deepEqual(await boom.json(), { error: 'INTERNAL_ERROR' }, 'internal details never leak');

        const nothing = await fetch(`${base}/nothing`);
        assert.equal(nothing.status, 204);
        assert.equal(await nothing.text(), '');
    });

    it('rejects oversized bodies with 413', async () => {
        const big = await post('/raw', 'x'.repeat(200)).catch(() => null);
        // The server answers 413 and then destroys the socket; some clients see the response, some a reset.
        if (big) {
            assert.equal(big.status, 413);
            assert.equal(((await big.json()) as { error: string }).error, 'PAYLOAD_TOO_LARGE');
        }
        const small = await post('/raw', 'hello');
        assert.equal(small.status, 200);
        assert.deepEqual(await small.json(), { text: 'hello' });
    });
});

describe('ServiceAuth', () => {
    it('accepts the exact bearer token only, in constant time, and reports the caller name', () => {
        const auth = new ServiceAuth({ token: 'a-very-secret-token-value' });
        const principal = auth.authenticate({ authorization: 'Bearer a-very-secret-token-value', 'x-redbank-service': 'agent-gateway' });
        assert.deepEqual(principal, { service: 'agent-gateway' });
        assert.deepEqual(auth.authenticate({ authorization: 'bearer a-very-secret-token-value' }), { service: 'unknown-service' });
        assert.throws(() => auth.authenticate({}), (error: unknown) => error instanceof HttpError && error.status === 401 && error.code === 'SERVICE_TOKEN_REQUIRED');
        assert.throws(() => auth.authenticate({ authorization: 'Bearer wrong' }), (error: unknown) => error instanceof HttpError && error.code === 'SERVICE_TOKEN_INVALID');
        assert.throws(() => auth.authenticate({ authorization: 'Bearer a-very-secret-token-valueX' }), HttpError);
        assert.throws(() => auth.authenticate({ authorization: 'Basic abc' }), HttpError);
        assert.throws(() => new ServiceAuth({ token: 'short' }), ConfigError);
        assert.deepEqual(ServiceAuth.headers('tok', 'svc'), { authorization: 'Bearer tok', 'x-redbank-service': 'svc' });
    });

    it('resolves the token per mode: required in live, development default in mock', () => {
        const warnings: string[] = [];
        assert.equal(resolveServiceToken('configured-token-0123456', 'live'), 'configured-token-0123456');
        assert.equal(resolveServiceToken(undefined, 'mock', (message) => warnings.push(message)), DEV_SERVICE_TOKEN);
        assert.equal(warnings.length, 1);
        assert.throws(() => resolveServiceToken(undefined, 'live'), ConfigError);
        assert.match(generateServiceToken(), /^[A-Za-z0-9_-]{40,}$/);
        assert.notEqual(generateServiceToken(), generateServiceToken());
    });
});

describe('JsonHttpClient', () => {
    let server: Server;
    let base = '';
    let flaky = 0;
    const seen: Array<{ path: string; authorization?: string; service?: string; body?: unknown }> = [];

    before(async () => {
        const auth = new ServiceAuth({ token: 'client-test-token-0123456789' });
        const router = new JsonRouter()
            .post('/ok', async (ctx) => {
                seen.push({ path: '/ok', authorization: ctx.headers.authorization, service: ctx.headers['x-redbank-service'] as string, body: await ctx.readJson() });
                return { status: 200, body: { echoed: await ctx.readJson() } };
            })
            .post('/secure', async (ctx) => {
                auth.authenticate(ctx.headers);
                return { status: 200, body: { ok: true } };
            })
            .get('/flaky', async () => {
                flaky += 1;
                if (flaky < 3) throw new HttpError(503, 'TRY_LATER', 'warming up');
                return { status: 200, body: { attempt: flaky } };
            })
            .get('/conflict', async () => {
                throw new HttpError(409, 'CONFLICT', 'already decided');
            })
            .get('/text', async () => ({ status: 200, body: { value: 'not-a-number' } }));
        server = createJsonServer({ router, logger: silentLogger });
        base = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
    });
    after(() => closeServer(server));

    it('sends JSON with service credentials and validates responses', async () => {
        const client = new JsonHttpClient({ baseUrl: `${base}/`, serviceToken: 'client-test-token-0123456789', serviceName: 'unit-test', sleep: async () => undefined });
        const result = await client.post('/ok', { hello: 'world' }, z.object({ echoed: z.object({ hello: z.string() }) }));
        assert.deepEqual(result, { echoed: { hello: 'world' } });
        assert.equal(seen[0].authorization, 'Bearer client-test-token-0123456789');
        assert.equal(seen[0].service, 'unit-test');
        assert.deepEqual(await client.post('/secure', {}), { ok: true });

        await assert.rejects(client.get('/text', z.object({ value: z.number() })), (error: unknown) => error instanceof RemoteCallError && error.code === 'UNEXPECTED_BODY' && !error.retryable);
    });

    it('retries retryable failures with backoff and surfaces remote error codes for final ones', async () => {
        const naps: number[] = [];
        const client = new JsonHttpClient({ baseUrl: base, retries: 3, sleep: async (ms) => void naps.push(ms) });
        assert.deepEqual(await client.get('/flaky'), { attempt: 3 });
        assert.deepEqual(naps, [200, 400]);

        await assert.rejects(client.get('/conflict'), (error: unknown) => {
            assert.ok(error instanceof RemoteCallError);
            assert.equal(error.status, 409);
            assert.equal(error.code, 'CONFLICT');
            assert.equal(error.detail, 'already decided');
            assert.equal(error.retryable, false);
            return true;
        });

        const unauthenticated = new JsonHttpClient({ baseUrl: base, sleep: async () => undefined });
        await assert.rejects(unauthenticated.post('/secure', {}), (error: unknown) => error instanceof RemoteCallError && error.status === 401 && error.code === 'SERVICE_TOKEN_REQUIRED');

        let attempts = 0;
        const dead = new JsonHttpClient({
            baseUrl: 'http://127.0.0.1:9',
            retries: 2,
            sleep: async () => undefined,
            fetchImpl: async () => {
                attempts += 1;
                throw new Error('ECONNREFUSED');
            }
        });
        await assert.rejects(dead.get('/x'), (error: unknown) => error instanceof RemoteCallError && error.code === 'TRANSPORT' && error.retryable);
        assert.equal(attempts, 3, 'one call plus two retries');
    });
});
