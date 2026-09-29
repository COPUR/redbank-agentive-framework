import { LlmTransportError } from '../../errors';
import type { Logger } from '../../logger';
import type { InferenceEngine, StructuredOutputMode } from '../../config';
import { metrics } from '../../metrics';
import {
    countImages,
    estimateTokens,
    messageText,
    type CompletionRequest,
    type CompletionResult,
    type InferencePriority,
    type LlmProvider,
    type ModelTier
} from '../../ports/llm';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const circuitEvents = metrics.counter('inference_circuit_events_total', 'Inference circuit breaker events', ['event']);
const promptTokens = metrics.counter('inference_prompt_tokens_total', 'Prompt (prefill) tokens sent to the inference engine', ['tier', 'cached']);
const completionTokens = metrics.counter('inference_completion_tokens_total', 'Completion (decode) tokens received from the inference engine', ['tier']);
// Non-streamed calls: this is the total response time (prefill + decode), the metric to watch at p95/p99 per tier.
const requestDuration = metrics.histogram('inference_request_duration_seconds', 'Total response time of inference requests', ['tier', 'engine', 'outcome']);

export interface CircuitBreakerOptions {
    /** Consecutive transport failures that open the circuit. */
    failures: number;
    /** How long the circuit stays open before one trial request is let through. */
    resetMs: number;
}

export interface OpenAiCompatibleOptions {
    /** Engine behind the endpoint; selects engine-specific request parameters (default `vllm`). */
    engine?: InferenceEngine;
    /** e.g. `http://vllm.redbank.local:8000/v1` */
    baseUrl: string;
    apiKey?: string;
    /** Model id per routing tier; a tier without a model is refused (`supportsTier` false). */
    models: Partial<Record<ModelTier, string>>;
    timeoutMs: number;
    /** What to ask the server to enforce. `json_schema` requires a server with guided decoding. */
    structuredOutput: StructuredOutputMode;
    /** Fail fast while the endpoint is down instead of queueing every caller on timeouts. */
    circuitBreaker?: CircuitBreakerOptions;
    fetchImpl?: FetchLike;
    logger?: Logger;
    defaultTemperature?: number;
    now?: () => number;
}

interface ChatCompletionResponse {
    model?: string;
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        /** Prefix-cache hits, reported by vLLM and SGLang as an OpenAI-compatible detail. */
        prompt_tokens_details?: { cached_tokens?: number };
    };
}

/**
 * Engine profiles. Every engine here speaks the OpenAI chat API; they differ in how
 * structured output is requested and whether a request can carry a scheduling
 * priority. Prefix caching (vLLM automatic prefix caching, SGLang RadixAttention)
 * needs nothing in the request: it rewards the stable-prefix prompt layout that
 * `CognitiveClient` produces.
 */
export interface EngineProfile {
    name: InferenceEngine;
    /** Builds the `response_format` (and any engine-specific decoding parameters) for a JSON contract. */
    structured(wanted: NonNullable<CompletionRequest['responseFormat']>, mode: StructuredOutputMode): Record<string, unknown>;
    /** Request-level scheduling priority, when the engine supports one. */
    priority?(priority: InferencePriority): Record<string, unknown>;
}

const jsonSchemaFormat = (wanted: Extract<NonNullable<CompletionRequest['responseFormat']>, { type: 'json_schema' }>, strict: boolean) => ({
    response_format: { type: 'json_schema', json_schema: { name: wanted.name, schema: wanted.schema, ...(strict ? { strict: true } : {}) } }
});

export const ENGINE_PROFILES: Record<InferenceEngine, EngineProfile> = {
    vllm: {
        name: 'vllm',
        structured: (wanted, mode) => (wanted.type === 'json_schema' && mode === 'json_schema' ? jsonSchemaFormat(wanted, true) : { response_format: { type: 'json_object' } }),
        // vLLM priority scheduling (--scheduling-policy priority): lower value runs first.
        priority: (priority) => ({ priority: priority === 'interactive' ? 0 : 10 })
    },
    sglang: {
        name: 'sglang',
        // SGLang accepts the OpenAI json_schema response format (and its own `regex` / `ebnf` extras); no `strict` flag.
        structured: (wanted, mode) => (wanted.type === 'json_schema' && mode === 'json_schema' ? jsonSchemaFormat(wanted, false) : { response_format: { type: 'json_object' } })
        // SGLang has no per-request priority in the OpenAI API; its scheduler orders by shared prefix (LPM).
    },
    generic: {
        name: 'generic',
        structured: (wanted, mode) => (wanted.type === 'json_schema' && mode === 'json_schema' ? jsonSchemaFormat(wanted, true) : { response_format: { type: 'json_object' } })
    }
};

type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * `LlmProvider` for vLLM, SGLang and any other OpenAI-compatible `/chat/completions`
 * endpoint. Uses the platform `fetch`, so it has no dependencies.
 *
 * Data-residency note: the base URL is expected to point at the air-gapped GPU
 * subnet. Nothing here adds telemetry or secondary egress; images travel as
 * data URLs inside the request, never as links the engine would have to fetch.
 */
export class OpenAiCompatibleLlmProvider implements LlmProvider {
    readonly name: string;

    private readonly fetchImpl: FetchLike;
    private readonly profile: EngineProfile;
    private readonly now: () => number;
    private circuit: CircuitState = 'closed';
    private consecutiveFailures = 0;
    private openedAt = 0;

    constructor(private readonly options: OpenAiCompatibleOptions) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.profile = ENGINE_PROFILES[options.engine ?? 'vllm'];
        this.name = `openai-compatible/${this.profile.name}`;
        this.now = options.now ?? (() => Date.now());
    }

    supportsTier(tier: ModelTier): boolean {
        return Boolean(this.options.models[tier]);
    }

    /** Current circuit breaker state (for /healthz and tests). */
    get circuitState(): CircuitState {
        this.refreshCircuit();
        return this.circuit;
    }

    async complete(request: CompletionRequest): Promise<CompletionResult> {
        this.refreshCircuit();
        if (this.circuit === 'open') {
            circuitEvents.inc({ event: 'rejected' });
            const retryInMs = Math.max(0, this.openedAt + (this.options.circuitBreaker?.resetMs ?? 0) - this.now());
            throw new LlmTransportError(`Inference circuit is open after ${this.consecutiveFailures} consecutive failure(s); retry in ${retryInMs} ms`, { retryable: false });
        }

        const model = this.options.models[request.tier];
        if (!model) throw new LlmTransportError(`No model configured for tier '${request.tier}'`, { retryable: false });
        const body: Record<string, unknown> = {
            model,
            messages: request.messages,
            temperature: request.temperature ?? this.options.defaultTemperature ?? 0
        };
        if (request.maxTokens) body.max_tokens = request.maxTokens;
        if (request.responseFormat && this.options.structuredOutput !== 'none') {
            Object.assign(body, this.profile.structured(request.responseFormat, this.options.structuredOutput));
        }
        if (request.priority && this.profile.priority) Object.assign(body, this.profile.priority(request.priority));

        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
        // Cache-aware routing hint: a router (consistent hash on this header) keeps one prefix on one replica.
        if (request.metadata.prefixKey) headers['x-redbank-prefix-key'] = request.metadata.prefixKey;

        const url = `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
        const started = this.now();

        let response: Response;
        try {
            response = await this.fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(this.options.timeoutMs)
            });
        } catch (error) {
            const timedOut = error instanceof Error && error.name === 'TimeoutError';
            this.recordFailure();
            requestDuration.observe({ tier: request.tier, engine: this.profile.name, outcome: timedOut ? 'timeout' : 'transport-error' }, (this.now() - started) / 1_000);
            throw new LlmTransportError(
                timedOut
                    ? `Inference request to ${url} timed out after ${this.options.timeoutMs} ms`
                    : `Inference request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
                { retryable: true, cause: error }
            );
        }

        if (!response.ok) {
            const detail = await safeText(response);
            const retryable = response.status >= 500 || response.status === 429;
            if (retryable) this.recordFailure();
            requestDuration.observe({ tier: request.tier, engine: this.profile.name, outcome: `http-${response.status}` }, (this.now() - started) / 1_000);
            throw new LlmTransportError(`Inference endpoint answered HTTP ${response.status}: ${detail.slice(0, 300)}`, { status: response.status, retryable });
        }

        let json: ChatCompletionResponse;
        try {
            json = (await response.json()) as ChatCompletionResponse;
        } catch (error) {
            this.recordFailure();
            throw new LlmTransportError('Inference endpoint returned a non-JSON body', { retryable: true, cause: error });
        }
        this.recordSuccess();
        requestDuration.observe({ tier: request.tier, engine: this.profile.name, outcome: 'ok' }, (this.now() - started) / 1_000);

        const choice = json.choices?.[0];
        const text = choice?.message?.content ?? '';
        const promptText = request.messages.map(messageText).join('\n');
        const usage = json.usage;
        const promptCount = usage?.prompt_tokens ?? estimateTokens(promptText) + 256 * countImages(request.messages);
        const completionCount = usage?.completion_tokens ?? estimateTokens(text);
        const cached = usage?.prompt_tokens_details?.cached_tokens;
        promptTokens.inc({ tier: request.tier, cached: 'no' }, Math.max(0, promptCount - (cached ?? 0)));
        if (cached) promptTokens.inc({ tier: request.tier, cached: 'yes' }, cached);
        completionTokens.inc({ tier: request.tier }, completionCount);

        this.options.logger?.debug(`[${this.name}] completion received`, {
            model: json.model ?? model,
            tier: request.tier,
            attempt: request.metadata.attempt,
            latencyMs: this.now() - started,
            cachedPromptTokens: cached
        });

        return {
            text,
            model: json.model ?? model,
            usage: {
                promptTokens: promptCount,
                completionTokens: completionCount,
                totalTokens: usage?.total_tokens ?? promptCount + completionCount,
                estimated: usage === undefined,
                ...(cached !== undefined ? { cachedPromptTokens: cached } : {})
            },
            latencyMs: this.now() - started,
            finishReason: choice?.finish_reason
        };
    }

    private refreshCircuit(): void {
        const breaker = this.options.circuitBreaker;
        if (!breaker || this.circuit !== 'open') return;
        if (this.now() - this.openedAt >= breaker.resetMs) {
            this.circuit = 'half-open';
            this.options.logger?.info(`[${this.name}] circuit half-open: letting one request through`);
        }
    }

    private recordFailure(): void {
        const breaker = this.options.circuitBreaker;
        if (!breaker) return;
        this.consecutiveFailures += 1;
        if (this.circuit === 'half-open' || this.consecutiveFailures >= breaker.failures) {
            if (this.circuit !== 'open') {
                circuitEvents.inc({ event: 'opened' });
                this.options.logger?.error(`[${this.name}] circuit OPEN after ${this.consecutiveFailures} consecutive failure(s); failing fast for ${breaker.resetMs} ms`);
            }
            this.circuit = 'open';
            this.openedAt = this.now();
        }
    }

    private recordSuccess(): void {
        if (this.circuit !== 'closed') {
            circuitEvents.inc({ event: 'closed' });
            this.options.logger?.info(`[${this.name}] circuit closed: inference endpoint healthy again`);
        }
        this.circuit = 'closed';
        this.consecutiveFailures = 0;
    }
}

async function safeText(response: Response): Promise<string> {
    try {
        return await response.text();
    } catch {
        return '';
    }
}
