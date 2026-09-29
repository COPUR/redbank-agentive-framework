/**
 * Port: language-model inference.
 *
 * The framework never talks to a model directly; agents go through
 * `CognitiveClient`, which depends on this port. Adapters:
 *   - `ScriptedLlmProvider`         deterministic fixtures for mock mode and tests
 *   - `OpenAiCompatibleLlmProvider` vLLM / any OpenAI-compatible chat endpoint
 */

/**
 * Compute-aware routing tiers.
 *  - `guard`: safety classifier (e.g. Llama Guard). Cheapest; only used for prompt inspection.
 *  - `slm`:   small instruct model (e.g. 8B). Extraction, classification, parsing.
 *  - `llm`:   large instruct model (e.g. 70B). Architectural reasoning.
 */
export type ModelTier = 'guard' | 'slm' | 'llm';

export const MODEL_TIERS: readonly ModelTier[] = ['guard', 'slm', 'llm'];

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export type ResponseFormat =
    | { type: 'json_object' }
    | { type: 'json_schema'; name: string; schema: Record<string, unknown> };

export interface CompletionRequest {
    tier: ModelTier;
    messages: ChatMessage[];
    temperature?: number;
    maxTokens?: number;
    /** Ask the server to constrain decoding. Ignored by adapters that cannot honour it. */
    responseFormat?: ResponseFormat;
    metadata: {
        agentId: string;
        /** Human-readable purpose, e.g. the schema name. Used for logs and cost attribution. */
        purpose: string;
        /** 1-based attempt counter within one `askJson` call. */
        attempt: number;
    };
}

export interface TokenUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** True when the numbers were estimated locally instead of reported by the server. */
    estimated: boolean;
}

export interface CompletionResult {
    /** Raw text returned by the model. `CognitiveClient` parses and validates it. */
    text: string;
    model: string;
    usage: TokenUsage;
    latencyMs: number;
    finishReason?: string;
}

export interface LlmProvider {
    readonly name: string;
    complete(request: CompletionRequest): Promise<CompletionResult>;
}

/** Rough token estimate used when a provider does not report usage (≈4 characters per token). */
export function estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
}

export function lastUserMessage(messages: ChatMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'user') return messages[i].content;
    }
    return '';
}

/** The original task prompt: the first user turn (later user turns are self-healing corrections). */
export function firstUserMessage(messages: ChatMessage[]): string {
    return messages.find((message) => message.role === 'user')?.content ?? '';
}
