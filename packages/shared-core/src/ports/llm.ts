/**
 * Port: language-model inference.
 *
 * The framework never talks to a model directly; agents go through
 * `CognitiveClient`, which depends on this port. Adapters:
 *   - `ScriptedLlmProvider`         deterministic fixtures for mock mode and tests
 *   - `OpenAiCompatibleLlmProvider` vLLM, SGLang or any OpenAI-compatible chat endpoint
 */

/**
 * Compute-aware routing tiers.
 *  - `guard`:  safety classifier (e.g. Llama Guard). Cheapest; only used for prompt inspection.
 *  - `slm`:    small instruct model (e.g. 8B). Extraction, classification, parsing.
 *  - `llm`:    large instruct model (e.g. 70B). Architectural reasoning.
 *  - `vision`: multimodal model (e.g. Llama 3.2 Vision). Diagrams and screenshots as input.
 *  - `cloud`:  escalation tier on an external (cloud) endpoint, used only when the local tiers cannot
 *              produce a grounded, valid answer and the deployment has opted in (ADR 0013). Never the
 *              first choice; never receives images or unredacted text.
 */
export type ModelTier = 'guard' | 'slm' | 'llm' | 'vision' | 'cloud';

/** The tiers served by the local inference engine. */
export type LocalModelTier = Exclude<ModelTier, 'cloud'>;

export const LOCAL_MODEL_TIERS: readonly LocalModelTier[] = ['guard', 'slm', 'llm', 'vision'];
export const MODEL_TIERS: readonly ModelTier[] = [...LOCAL_MODEL_TIERS, 'cloud'];

/** One part of a multimodal message (OpenAI-compatible content parts). */
export type MessageContentPart =
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } };

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant';
    /** Plain text, or content parts for multimodal turns (text + images). */
    content: string | MessageContentPart[];
}

export type ResponseFormat =
    | { type: 'json_object' }
    | { type: 'json_schema'; name: string; schema: Record<string, unknown> };

/**
 * Scheduling hint for the inference engine. `interactive` requests (a human is
 * waiting: gateway intents, approvals) go ahead of `batch` work (estate-wide
 * fan-outs, nightly audits) where the engine supports priorities.
 */
export type InferencePriority = 'interactive' | 'batch';

export interface CompletionRequest {
    tier: ModelTier;
    messages: ChatMessage[];
    temperature?: number;
    maxTokens?: number;
    /** Ask the server to constrain decoding. Ignored by adapters that cannot honour it. */
    responseFormat?: ResponseFormat;
    priority?: InferencePriority;
    metadata: {
        agentId: string;
        /** Human-readable purpose, e.g. the schema name. Used for logs and cost attribution. */
        purpose: string;
        /** 1-based attempt counter within one `askJson` call. */
        attempt: number;
        /**
         * Identifies the stable prefix of the prompt (schema, instructions, prefill). A cache-aware
         * router in front of several engine replicas can pin requests with the same key to the replica
         * that already holds that prefix in its KV cache (ADR 0012).
         */
        prefixKey?: string;
    };
}

export interface TokenUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** True when the numbers were estimated locally instead of reported by the server. */
    estimated: boolean;
    /** Prompt tokens served from the engine's prefix cache, when the server reports them. */
    cachedPromptTokens?: number;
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
    /** Whether a model is configured for the tier; providers that do not say are assumed to serve every tier. */
    supportsTier?(tier: ModelTier): boolean;
}

/** Rough token estimate used when a provider does not report usage (≈4 characters per token). */
export function estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
}

/** The text of a message: plain content, or the text parts of a multimodal one joined by newlines. */
export function messageText(message: ChatMessage): string {
    if (typeof message.content === 'string') return message.content;
    return message.content
        .filter((part): part is Extract<MessageContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
}

/** Number of image parts across the messages. */
export function countImages(messages: ChatMessage[]): number {
    return messages.reduce((total, message) => total + (typeof message.content === 'string' ? 0 : message.content.filter((part) => part.type === 'image_url').length), 0);
}

export function lastUserMessage(messages: ChatMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === 'user') return messageText(messages[i]);
    }
    return '';
}

/** The original task prompt: the first user turn (later user turns are self-healing corrections). */
export function firstUserMessage(messages: ChatMessage[]): string {
    const first = messages.find((message) => message.role === 'user');
    return first ? messageText(first) : '';
}
