/**
 * Typed error hierarchy. Every error carries a stable machine-readable `code`
 * so that orchestration code and dashboards can branch on it without parsing
 * messages.
 */

export type ErrorCode =
    | 'CONFIG_INVALID'
    | 'LLM_TRANSPORT'
    | 'LLM_OUTPUT_INVALID'
    | 'CACHE_FAILURE'
    | 'APPROVAL_DENIED'
    | 'APPROVAL_TIMEOUT'
    | 'SIGNATURE_INVALID'
    | 'WORKFLOW_INVALID_STATE'
    | 'WORKFLOW_INPUT_INVALID'
    | 'WORKFLOW_NOT_FOUND'
    | 'ACTIVITY_FAILED';

export class RedBankError extends Error {
    readonly code: ErrorCode;
    override readonly cause?: unknown;

    constructor(code: ErrorCode, message: string, cause?: unknown) {
        super(message);
        this.name = new.target.name;
        this.code = code;
        this.cause = cause;
    }
}

export class ConfigError extends RedBankError {
    constructor(message: string, cause?: unknown) {
        super('CONFIG_INVALID', message, cause);
    }
}

/** The inference endpoint could not be reached or answered with a non-2xx status. */
export class LlmTransportError extends RedBankError {
    readonly status?: number;
    readonly retryable: boolean;

    constructor(message: string, options: { status?: number; retryable?: boolean; cause?: unknown } = {}) {
        super('LLM_TRANSPORT', message, options.cause);
        this.status = options.status;
        this.retryable = options.retryable ?? true;
    }
}

export interface OutputIssue {
    path: string;
    message: string;
    /** True when a grounding check (not the parser or the schema) raised it. */
    grounding?: boolean;
}

/**
 * The model kept returning output that was not valid JSON or did not satisfy
 * the Zod contract, even after the self-healing retries were exhausted.
 */
export class LlmOutputInvalidError extends RedBankError {
    readonly attempts: number;
    readonly lastRawOutput: string;
    readonly issues: OutputIssue[];

    constructor(message: string, details: { attempts: number; lastRawOutput: string; issues: OutputIssue[] }) {
        super('LLM_OUTPUT_INVALID', message);
        this.attempts = details.attempts;
        this.lastRawOutput = details.lastRawOutput;
        this.issues = details.issues;
    }
}

export class CacheError extends RedBankError {
    constructor(message: string, cause?: unknown) {
        super('CACHE_FAILURE', message, cause);
    }
}

export class ApprovalDeniedError extends RedBankError {
    readonly requestId: string;
    readonly approver: string;

    constructor(requestId: string, approver: string, comment?: string) {
        super('APPROVAL_DENIED', `Approval ${requestId} denied by ${approver}${comment ? `: ${comment}` : ''}`);
        this.requestId = requestId;
        this.approver = approver;
    }
}

export class ApprovalTimeoutError extends RedBankError {
    readonly requestId: string;

    constructor(requestId: string, timeoutMs: number) {
        super('APPROVAL_TIMEOUT', `Approval ${requestId} was not decided within ${timeoutMs} ms`);
        this.requestId = requestId;
    }
}

export class SignatureInvalidError extends RedBankError {
    constructor(message: string, cause?: unknown) {
        super('SIGNATURE_INVALID', message, cause);
    }
}

export class WorkflowStateError extends RedBankError {
    constructor(message: string) {
        super('WORKFLOW_INVALID_STATE', message);
    }
}

/** The workflow input does not satisfy the definition's input contract. */
export class WorkflowInputError extends RedBankError {
    constructor(message: string, cause?: unknown) {
        super('WORKFLOW_INPUT_INVALID', message, cause);
    }
}

export class WorkflowNotFoundError extends RedBankError {
    constructor(workflowId: string) {
        super('WORKFLOW_NOT_FOUND', `Workflow ${workflowId} not found`);
    }
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === 'string' ? error : JSON.stringify(error);
}

/**
 * An activity could not be executed. `retryable` tells the workflow runtime whether
 * running the (idempotent) activity again can help: a worker that answered 5xx, a
 * timeout or a dropped connection can; an input the worker rejected as invalid (422)
 * or an activity it does not serve (404) cannot.
 */
export class ActivityExecutionError extends RedBankError {
    readonly activity: string;
    readonly retryable: boolean;
    readonly status?: number;

    constructor(activity: string, message: string, options: { retryable?: boolean; status?: number; cause?: unknown } = {}) {
        super('ACTIVITY_FAILED', message, options.cause);
        this.activity = activity;
        this.retryable = options.retryable ?? true;
        this.status = options.status;
    }
}
