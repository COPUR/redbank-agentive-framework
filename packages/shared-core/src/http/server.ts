import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import type { ZodError, ZodTypeAny, z } from 'zod';
import { errorMessage } from '../errors';
import type { Logger } from '../logger';
import { metrics as defaultMetrics, METRICS_CONTENT_TYPE, type MetricsRegistry } from '../metrics';
import { HttpError, PayloadTooLargeError } from './errors';

/**
 * Minimal JSON HTTP toolkit on `node:http` shared by every in-process server
 * (gateway, orchestrator, agent activity servers). Deliberately tiny: routing
 * with `:params`, bounded body reading, Zod-validated JSON bodies, uniform error
 * bodies and a request id on every log line. No framework dependency.
 */
export interface HttpRequestContext {
    method: string;
    url: URL;
    params: Record<string, string>;
    headers: IncomingHttpHeaders;
    requestId: string;
    raw: IncomingMessage;
    /** Reads the body once (bounded). Subsequent calls return the same text. */
    readBody(): Promise<string>;
    /** Reads and parses JSON; validates with `schema` when given (400 on failure). */
    readJson<S extends ZodTypeAny>(schema: S): Promise<z.infer<S>>;
    readJson(): Promise<unknown>;
}

export interface HttpResponse {
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
}

export type RouteHandler = (ctx: HttpRequestContext) => Promise<HttpResponse>;

interface Route {
    method: string;
    path: string;
    pattern: RegExp;
    keys: string[];
    handler: RouteHandler;
}

export class JsonRouter {
    private readonly routes: Route[] = [];

    get(path: string, handler: RouteHandler): this {
        return this.add('GET', path, handler);
    }

    post(path: string, handler: RouteHandler): this {
        return this.add('POST', path, handler);
    }

    add(method: string, path: string, handler: RouteHandler): this {
        const keys: string[] = [];
        const pattern = new RegExp(
            '^' +
                path
                    .split('/')
                    .map((segment) => {
                        if (segment.startsWith(':')) {
                            keys.push(segment.slice(1));
                            return '([A-Za-z0-9_.:-]{1,256})';
                        }
                        return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    })
                    .join('/') +
                '/?$'
        );
        this.routes.push({ method: method.toUpperCase(), path, pattern, keys, handler });
        return this;
    }

    /** Registered routes, as `METHOD /path/:param` templates (for documentation and health output). */
    list(): Array<{ method: string; path: string }> {
        return this.routes.map((route) => ({ method: route.method, path: route.path }));
    }

    match(method: string, pathname: string): { route: Route; params: Record<string, string> } | { allowed: string[] } | null {
        const allowed: string[] = [];
        for (const route of this.routes) {
            const match = pathname.match(route.pattern);
            if (!match) continue;
            if (route.method !== method.toUpperCase()) {
                allowed.push(route.method);
                continue;
            }
            const params: Record<string, string> = {};
            route.keys.forEach((key, index) => {
                params[key] = decodeURIComponent(match[index + 1]);
            });
            return { route, params };
        }
        return allowed.length > 0 ? { allowed } : null;
    }
}

export interface JsonServerOptions {
    router: JsonRouter;
    logger: Logger;
    /** Base used to resolve relative request URLs (host header is not trusted). */
    publicUrl?: string;
    maxBodyBytes?: number;
    /** Tag added to every log line and metric, e.g. the service name. */
    name?: string;
    /** Prometheus registry served at `GET /metrics` (default: the process-wide registry; `null` disables). */
    metrics?: MetricsRegistry | null;
    /**
     * Static files served for GET requests no route matches (a console's HTML, CSS and JS): the
     * directory, the file for `/` (default `index.html`) and whether unknown extension-less paths
     * fall back to it (single-page apps) — never paths under `apiPrefixes` (default `/api/`), which
     * stay 404 so a client never mistakes the page for a JSON answer. Paths never escape the
     * directory; unknown extensions are refused.
     */
    static?: { dir: string; index?: string; spaFallback?: boolean; apiPrefixes?: string[] };
}

const STATIC_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8'
};

/** Resolves a request path inside `dir`, or returns undefined when it would escape it or has no servable type. */
export function resolveStaticFile(dir: string, pathname: string, index = 'index.html'): string | undefined {
    const base = resolve(dir);
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return undefined;
    }
    const relative = decoded === '/' || decoded === '' ? index : decoded.replace(/^\/+/, '');
    if (relative.split('/').some((segment) => segment === '..' || segment.startsWith('.'))) return undefined;
    const target = resolve(base, relative);
    if (target !== base && !target.startsWith(base + sep)) return undefined;
    if (!STATIC_TYPES[extname(target).toLowerCase()]) return undefined;
    return target;
}

async function serveStatic(options: NonNullable<JsonServerOptions['static']>, pathname: string, res: ServerResponse): Promise<number | undefined> {
    const index = options.index ?? 'index.html';
    let target = resolveStaticFile(options.dir, pathname, index);
    let info = target ? await stat(target).catch(() => undefined) : undefined;
    const apiPath = (options.apiPrefixes ?? ['/api/']).some((prefix) => pathname.startsWith(prefix));
    if ((!target || !info?.isFile()) && options.spaFallback && !extname(pathname) && !apiPath) {
        target = resolveStaticFile(options.dir, '/', index);
        info = target ? await stat(target).catch(() => undefined) : undefined;
    }
    if (!target || !info?.isFile()) return undefined;
    const type = STATIC_TYPES[extname(target).toLowerCase()];
    res.writeHead(200, { 'content-type': type, 'content-length': info.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    await new Promise<void>((done, fail) => {
        createReadStream(target!).on('error', fail).on('end', done).pipe(res);
    });
    return 200;
}

export function createJsonServer(options: JsonServerOptions): Server {
    const maxBody = options.maxBodyBytes ?? 1_000_000;
    const base = options.publicUrl ?? 'http://localhost';
    const log = options.logger;
    const service = options.name ?? 'http';
    const registry = options.metrics === undefined ? defaultMetrics : options.metrics;
    const requests = registry?.counter('http_requests_total', 'HTTP requests handled', ['service', 'method', 'route', 'status']);
    const durations = registry?.histogram('http_request_duration_seconds', 'HTTP request latency', ['service', 'method', 'route']);

    return createServer(async (req, res) => {
        const requestId = randomUUID();
        const started = Date.now();
        let status = 500;
        let route = 'unmatched';
        try {
            const url = new URL(req.url ?? '/', base);
            if (registry && req.method === 'GET' && url.pathname === '/metrics') {
                route = '/metrics';
                status = 200;
                const text = registry.render();
                res.writeHead(200, { 'content-type': METRICS_CONTENT_TYPE, 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
                res.end(text);
                return;
            }
            const matched = options.router.match(req.method ?? 'GET', url.pathname);
            if (!matched && options.static && (req.method === 'GET' || req.method === 'HEAD')) {
                const served = await serveStatic(options.static, url.pathname, res);
                if (served) {
                    route = 'static';
                    status = served;
                    return;
                }
            }
            if (!matched) throw new HttpError(404, 'NOT_FOUND');
            if ('allowed' in matched) throw new HttpError(405, 'METHOD_NOT_ALLOWED', undefined, { allowed: matched.allowed });
            route = matched.route.path;

            let bodyText: string | undefined;
            const ctx: HttpRequestContext = {
                method: req.method ?? 'GET',
                url,
                params: matched.params,
                headers: req.headers,
                requestId,
                raw: req,
                readBody: async () => {
                    if (bodyText === undefined) bodyText = await readBody(req, maxBody);
                    return bodyText;
                },
                readJson: (async (schema?: ZodTypeAny) => {
                    const text = await ctx.readBody();
                    let parsed: unknown;
                    try {
                        parsed = text.trim() === '' ? undefined : JSON.parse(text);
                    } catch {
                        throw new HttpError(400, 'MALFORMED_JSON');
                    }
                    if (!schema) return parsed;
                    const result = schema.safeParse(parsed);
                    if (!result.success) {
                        throw new HttpError(400, 'VALIDATION_FAILED', formatZodError(result.error));
                    }
                    return result.data;
                }) as HttpRequestContext['readJson']
            };

            const response = await matched.route.handler(ctx);
            status = response.status;
            sendJson(res, response.status, response.body, response.headers);
        } catch (error) {
            const httpError = toHttpError(error);
            status = httpError.status;
            if (httpError.status >= 500) log.error(`[${service}] ${req.method} ${req.url} failed: ${errorMessage(error)}`, { requestId });
            sendJson(res, httpError.status, httpError.toBody(), httpError.headers);
            if (error instanceof PayloadTooLargeError) req.destroy();
        } finally {
            const ms = Date.now() - started;
            requests?.inc({ service, method: req.method ?? 'GET', route, status });
            if (route !== '/metrics') durations?.observe({ service, method: req.method ?? 'GET', route }, ms / 1_000);
            log.debug(`[${service}] ${req.method} ${req.url} → ${status}`, { requestId, ms });
        }
    });
}

export function listen(server: Server, port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            const address = server.address();
            resolve(address && typeof address === 'object' ? address.port : port);
        });
    });
}

export function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

export function header(headers: IncomingHttpHeaders, name: string): string | undefined {
    const value = headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
}

/**
 * The address a request came from: the socket's peer, or the first `X-Forwarded-For`
 * hop when `trustProxy` is set (only behind an ingress that overwrites the header).
 */
export function remoteAddress(request: Pick<HttpRequestContext, 'headers' | 'raw'>, trustProxy = false): string {
    if (trustProxy) {
        const forwarded = header(request.headers, 'x-forwarded-for');
        const first = forwarded?.split(',')[0]?.trim();
        if (first) return first;
    }
    return request.raw.socket?.remoteAddress ?? 'unknown';
}

export function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        ...extraHeaders
    });
    res.end(text);
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let failed = false;
        req.on('data', (chunk: Buffer) => {
            if (failed) return;
            size += chunk.length;
            if (size > maxBytes) {
                failed = true;
                req.pause();
                reject(new PayloadTooLargeError(maxBytes));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', reject);
    });
}

function toHttpError(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof SyntaxError) return new HttpError(400, 'MALFORMED_JSON');
    return new HttpError(500, 'INTERNAL_ERROR');
}

function formatZodError(error: ZodError): string {
    return error.issues
        .slice(0, 8)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
}
