import { LlmTransportError } from '../../errors';
import type { EmbeddingProvider } from '../../ports/embeddings';
import type { FetchLike } from '../llm/openai_compatible';

export interface OpenAiCompatibleEmbeddingOptions {
    baseUrl: string;
    apiKey?: string;
    model: string;
    dimensions: number;
    timeoutMs: number;
    fetchImpl?: FetchLike;
}

interface EmbeddingResponse {
    data?: Array<{ embedding?: number[] }>;
}

/** `/v1/embeddings` on the same OpenAI-compatible inference endpoint (vLLM serves embedding models too). */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
    readonly name = 'openai-compatible-embeddings';
    readonly dimensions: number;

    private readonly fetchImpl: FetchLike;

    constructor(private readonly options: OpenAiCompatibleEmbeddingOptions) {
        this.dimensions = options.dimensions;
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    }

    async embed(text: string): Promise<number[]> {
        const url = `${this.options.baseUrl.replace(/\/+$/, '')}/embeddings`;
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

        let response: Response;
        try {
            response = await this.fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ model: this.options.model, input: text }),
                signal: AbortSignal.timeout(this.options.timeoutMs)
            });
        } catch (error) {
            throw new LlmTransportError(`Embedding request to ${url} failed`, { retryable: true, cause: error });
        }
        if (!response.ok) {
            throw new LlmTransportError(`Embedding endpoint answered HTTP ${response.status}`, {
                status: response.status,
                retryable: response.status >= 500
            });
        }
        const json = (await response.json()) as EmbeddingResponse;
        const embedding = json.data?.[0]?.embedding;
        if (!embedding || embedding.length !== this.dimensions) {
            throw new LlmTransportError(
                `Embedding endpoint returned ${embedding?.length ?? 0} dimensions, expected ${this.dimensions}`,
                { retryable: false }
            );
        }
        return embedding;
    }
}
