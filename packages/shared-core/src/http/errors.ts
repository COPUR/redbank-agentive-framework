/**
 * HTTP-level errors shared by the in-process servers (gateway, orchestrator,
 * agent activity servers) and the JSON client that calls them.
 */
export class HttpError extends Error {
    readonly status: number;
    readonly code: string;
    readonly detail?: string;
    /** Extra fields merged into the JSON error body (e.g. `category`). */
    readonly extra?: Record<string, unknown>;
    /** Response headers that accompany the error (e.g. `retry-after`, `allow`). */
    readonly headers?: Record<string, string>;

    constructor(status: number, code: string, detail?: string, extra?: Record<string, unknown>, headers?: Record<string, string>) {
        super(detail ?? code);
        this.name = 'HttpError';
        this.status = status;
        this.code = code;
        this.detail = detail;
        this.extra = extra;
        this.headers = headers;
    }

    toBody(): Record<string, unknown> {
        return { error: this.code, ...(this.detail ? { detail: this.detail } : {}), ...(this.extra ?? {}) };
    }
}

export class PayloadTooLargeError extends HttpError {
    constructor(maxBytes: number) {
        super(413, 'PAYLOAD_TOO_LARGE', `Body exceeds ${maxBytes} bytes`);
    }
}

/** A call to another service failed. `status` is the remote status when there was a response. */
export class RemoteCallError extends Error {
    readonly status?: number;
    readonly code: string;
    readonly detail?: string;
    readonly retryable: boolean;

    constructor(message: string, options: { status?: number; code?: string; detail?: string; retryable?: boolean; cause?: unknown } = {}) {
        super(message, { cause: options.cause });
        this.name = 'RemoteCallError';
        this.status = options.status;
        this.code = options.code ?? (options.status ? `HTTP_${options.status}` : 'TRANSPORT');
        this.detail = options.detail;
        this.retryable = options.retryable ?? (options.status === undefined || options.status >= 500 || options.status === 429);
    }
}
