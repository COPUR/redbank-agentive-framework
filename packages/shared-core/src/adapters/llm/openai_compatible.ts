import { LlmTransportError } from '../../errors';
import type { Logger } from '../../logger';
import type { StructuredOutputMode } from '../../config';
import {
    estimateTokens,
    type CompletionRequest,
    type CompletionResult,
    type LlmProvider,
    type ModelTier
} from '../../ports/llm';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAiCompatibleOptions {
    /** e.g. `http://vllm.redbank.local:8000/v1` */
    baseUrl: string;
    apiKey?: string;
    /** Model id per routing tier. */
    models: Record<ModelTier, string>;
    timeoutMs: number;
    /** What to ask the server to enforce. `json_schema` requires a server with guided decoding. */
    structuredOutput: StructuredOutputMode;
    fetchImpl?: FetchLike;
    logger?: Logger;
    defaultTemperature?: number;
}

interface ChatCompletionResponse {
    model?: string;
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/**
 * `LlmProvider` for vLLM and any other OpenAI-compatible `/chat/completions`
 * endpoint. Uses the platform `fetch`, so it has no dependencies.
 *
 * Data-residency note: the base URL is expected to point at the air-gapped GPU
 * subnet. Nothing here adds telemetry or secondary egress.
 */
export class OpenAiCompatibleLlmProvider implements LlmProvider {
    readonly name = 'openai-compatible';

    private readonly fetchImpl: FetchLike;

    constructor(private readonly options: OpenAiCompatibleOptions) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    }

    async complete(request: CompletionRequest): Promise<CompletionResult> {
        const model = this.options.models[request.tier];
        const body: Record<string, unknown> = {
            model,
            messages: request.messages,
            temperature: request.temperature ?? this.options.defaultTemperature ?? 0
        };
        if (request.maxTokens) body.max_tokens = request.maxTokens;

        const responseFormat = this.resolveResponseFormat(request);
        if (responseFormat) body.response_format = responseFormat;

        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

        const url = `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
        const started = Date.now();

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
            throw new LlmTransportError(
                timedOut
                    ? `Inference request to ${url} timed out after ${this.options.timeoutMs} ms`
                    : `Inference request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
                { retryable: true, cause: error }
            );
        }

        if (!response.ok) {
            const detail = await safeText(response);
            throw new LlmTransportError(`Inference endpoint answered HTTP ${response.status}: ${detail.slice(0, 300)}`, {
                status: response.status,
                retryable: response.status >= 500 || response.status === 429
            });
        }

        let json: ChatCompletionResponse;
        try {
            json = (await response.json()) as ChatCompletionResponse;
        } catch (error) {
            throw new LlmTransportError('Inference endpoint returned a non-JSON body', { retryable: true, cause: error });
        }

        const choice = json.choices?.[0];
        const text = choice?.message?.content ?? '';
        const promptText = request.messages.map((m) => m.content).join('\n');
        const usage = json.usage;
        const promptTokens = usage?.prompt_tokens ?? estimateTokens(promptText);
        const completionTokens = usage?.completion_tokens ?? estimateTokens(text);

        this.options.logger?.debug(`[${this.name}] completion received`, {
            model: json.model ?? model,
            tier: request.tier,
            attempt: request.metadata.attempt,
            latencyMs: Date.now() - started
        });

        return {
            text,
            model: json.model ?? model,
            usage: {
                promptTokens,
                completionTokens,
                totalTokens: usage?.total_tokens ?? promptTokens + completionTokens,
                estimated: usage === undefined
            },
            latencyMs: Date.now() - started,
            finishReason: choice?.finish_reason
        };
    }

    private resolveResponseFormat(request: CompletionRequest): Record<string, unknown> | undefined {
        const wanted = request.responseFormat;
        if (!wanted || this.options.structuredOutput === 'none') return undefined;
        if (wanted.type === 'json_schema' && this.options.structuredOutput === 'json_schema') {
            return { type: 'json_schema', json_schema: { name: wanted.name, schema: wanted.schema, strict: true } };
        }
        // Either the caller only wants a JSON object, or the server cannot enforce schemas.
        return { type: 'json_object' };
    }
}

async function safeText(response: Response): Promise<string> {
    try {
        return await response.text();
    } catch {
        return '';
    }
}
