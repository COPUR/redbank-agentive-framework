import type { ZodTypeAny, z } from 'zod';
import type { FetchLike } from '../adapters/llm/openai_compatible';
import { RemoteCallError } from './errors';
import { ServiceAuth } from './service_auth';

export interface JsonHttpClientOptions {
    baseUrl: string;
    /** Internal service token; sent as a bearer token with the caller's service name. */
    serviceToken?: string;
    serviceName?: string;
    /** Static headers for external APIs (e.g. `authorization: Basic …`, `x-api-key`). */
    headers?: Record<string, string>;
    timeoutMs?: number;
    /** Retries for retryable failures (5xx, 429, transport). Default 2. */
    retries?: number;
    fetchImpl?: FetchLike;
    sleep?: (ms: number) => Promise<void>;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Small JSON client for service-to-service calls. Maps failures to
 * `RemoteCallError` (with the remote error code/detail when the body is JSON),
 * retries retryable ones with backoff and validates responses with Zod when a
 * schema is given.
 */
export class JsonHttpClient {
    private readonly fetchImpl: FetchLike;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly baseUrl: string;

    constructor(private readonly options: JsonHttpClientOptions) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    }

    /** GET; with a schema the body is validated and typed, without one it is returned as parsed JSON. */
    get<S extends ZodTypeAny>(path: string, schema: S): Promise<z.infer<S>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    get(path: string): Promise<any>;
    get(path: string, schema?: ZodTypeAny): Promise<unknown> {
        return this.call('GET', path, undefined, schema);
    }

    post<S extends ZodTypeAny>(path: string, body: unknown, schema: S): Promise<z.infer<S>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    post(path: string, body: unknown): Promise<any>;
    post(path: string, body: unknown, schema?: ZodTypeAny): Promise<unknown> {
        return this.call('POST', path, body, schema);
    }

    /** Any method; `contentType` overrides the JSON default (e.g. Kubernetes merge patches). */
    request<S extends ZodTypeAny>(method: HttpMethod, path: string, body: unknown, schema: S, contentType?: string): Promise<z.infer<S>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request(method: HttpMethod, path: string, body?: unknown, schema?: undefined, contentType?: string): Promise<any>;
    request(method: HttpMethod, path: string, body?: unknown, schema?: ZodTypeAny, contentType?: string): Promise<unknown> {
        return this.call(method, path, body, schema, contentType);
    }

    private async call(method: HttpMethod, path: string, body: unknown, schema?: ZodTypeAny, contentType?: string): Promise<unknown> {
        const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
        const headers: Record<string, string> = { accept: 'application/json', ...(this.options.headers ?? {}) };
        if (body !== undefined) headers['content-type'] = contentType ?? 'application/json';
        if (this.options.serviceToken) Object.assign(headers, ServiceAuth.headers(this.options.serviceToken, this.options.serviceName ?? 'unknown-service'));

        const retries = this.options.retries ?? 2;
        let attempt = 0;
        for (;;) {
            attempt += 1;
            let response: Response;
            try {
                response = await this.fetchImpl(url, {
                    method,
                    headers,
                    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
                    signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000)
                });
            } catch (error) {
                const failure = new RemoteCallError(`${method} ${url} failed: ${error instanceof Error ? error.message : String(error)}`, { retryable: true, cause: error });
                if (attempt <= retries) {
                    await this.sleep(Math.min(2_000, 100 * 2 ** attempt));
                    continue;
                }
                throw failure;
            }

            const text = await response.text();
            let parsed: unknown = undefined;
            if (text.trim() !== '') {
                try {
                    parsed = JSON.parse(text);
                } catch {
                    parsed = undefined;
                }
            }

            if (!response.ok) {
                // Framework services answer `{error, detail}`; GitHub and most public APIs answer `{message}`.
                const errorBody = (parsed ?? {}) as { error?: string; detail?: string; message?: string };
                const detail = errorBody.detail ?? (typeof errorBody.message === 'string' ? errorBody.message : undefined);
                const failure = new RemoteCallError(`${method} ${url} → HTTP ${response.status}${errorBody.error ? ` ${errorBody.error}` : detail ? ` (${detail})` : ''}`, {
                    status: response.status,
                    code: errorBody.error,
                    detail
                });
                if (failure.retryable && attempt <= retries) {
                    await this.sleep(Math.min(2_000, 100 * 2 ** attempt));
                    continue;
                }
                throw failure;
            }

            if (!schema) return parsed;
            const validated = schema.safeParse(parsed);
            if (!validated.success) {
                throw new RemoteCallError(`${method} ${url} returned an unexpected body: ${validated.error.issues[0]?.message ?? 'validation failed'}`, {
                    status: response.status,
                    code: 'UNEXPECTED_BODY',
                    retryable: false
                });
            }
            return validated.data;
        }
    }
}
