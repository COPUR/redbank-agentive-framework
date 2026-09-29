import { LlmTransportError } from '../../errors';
import type { Logger } from '../../logger';
import {
    estimateTokens,
    firstUserMessage,
    type CompletionRequest,
    type CompletionResult,
    type LlmProvider,
    type ModelTier
} from '../../ports/llm';

/**
 * How a scripted rule should misbehave before it starts answering correctly.
 * This is what lets mock mode exercise the *real* self-healing loop in
 * `CognitiveClient`: the first N attempts return something the client must
 * reject, and the client's amended prompt is visible in `calls`.
 */
export interface FailureScript {
    /** Number of attempts (per rule) that fail before the rule answers correctly. */
    attempts: number;
    mode: 'malformed_json' | 'schema_violation' | 'transport_error';
    /** For `schema_violation`: the invalid object to return. Defaults to `{ "unexpected": true }`. */
    payload?: unknown;
}

export interface ScriptedRule {
    /** Name shown in logs/tests. */
    name: string;
    /** Restrict the rule to one tier (`guard`, `slm`, `llm`). Any tier when omitted. */
    tier?: ModelTier;
    /**
     * Substring, regular expression or predicate evaluated against the original task
     * prompt (the first user message). Self-healing corrections append further user
     * turns, so matching on the first one keeps a rule stable across retries.
     */
    when: string | RegExp | ((userText: string, request: CompletionRequest) => boolean);
    /** The object (serialised to JSON) or raw text the model "produces". */
    respond: unknown | ((userText: string, request: CompletionRequest) => unknown);
    failFirst?: FailureScript;
}

export interface ScriptedLlmOptions {
    /** Returned when no rule matches. Defaults to throwing, so silent mismatches cannot hide. */
    fallback?: unknown;
    /** Simulated latency, in milliseconds. */
    latencyMs?: number;
    logger?: Logger;
}

/**
 * Deterministic `LlmProvider` for mock mode and tests.
 *
 * Unlike the previous implementation, the fixtures are owned by the caller
 * (each agent ships its own `fixtures.ts`) and every response goes through the
 * same text → JSON → Zod path as a real model response.
 */
export class ScriptedLlmProvider implements LlmProvider {
    readonly name = 'scripted-llm';
    /** Every request received, in order. Tests assert on the amended prompts here. */
    readonly calls: CompletionRequest[] = [];

    private readonly attemptsPerRule = new Map<string, number>();

    constructor(
        private readonly rules: ScriptedRule[],
        private readonly options: ScriptedLlmOptions = {}
    ) {}

    async complete(request: CompletionRequest): Promise<CompletionResult> {
        this.calls.push(request);
        const started = Date.now();
        const userText = firstUserMessage(request.messages);
        const rule = this.rules.find((candidate) => matches(candidate, userText, request));
        const promptText = request.messages.map((m) => m.content).join('\n');

        if (this.options.latencyMs) {
            await new Promise((resolve) => setTimeout(resolve, this.options.latencyMs));
        }

        let text: string;
        if (rule) {
            const attempt = (this.attemptsPerRule.get(rule.name) ?? 0) + 1;
            this.attemptsPerRule.set(rule.name, attempt);
            text = this.render(rule, attempt, userText, request);
        } else if (this.options.fallback !== undefined) {
            text = serialise(this.options.fallback);
        } else {
            throw new LlmTransportError(
                `ScriptedLlmProvider: no fixture matches the prompt for tier '${request.tier}' (purpose: ${request.metadata.purpose}). ` +
                    `Add a ScriptedRule or pass a fallback.`,
                { retryable: false }
            );
        }

        this.options.logger?.debug(`[Scripted LLM] ${rule ? `rule '${rule.name}'` : 'fallback'} answered`, {
            tier: request.tier,
            attempt: request.metadata.attempt
        });

        const promptTokens = estimateTokens(promptText);
        const completionTokens = estimateTokens(text);
        return {
            text,
            model: `scripted/${request.tier}`,
            usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, estimated: true },
            latencyMs: Date.now() - started,
            finishReason: 'stop'
        };
    }

    /** Resets the per-rule attempt counters (useful between test cases). */
    reset(): void {
        this.attemptsPerRule.clear();
        this.calls.length = 0;
    }

    private render(rule: ScriptedRule, attempt: number, userText: string, request: CompletionRequest): string {
        const failure = rule.failFirst;
        if (failure && attempt <= failure.attempts) {
            switch (failure.mode) {
                case 'malformed_json':
                    // A realistic hallucination: the model starts answering in JSON and trails off.
                    return `{"status": "OK", "note": "unterminated string`;
                case 'schema_violation':
                    return serialise(failure.payload ?? { unexpected: true });
                case 'transport_error':
                    throw new LlmTransportError('Simulated inference endpoint failure (503)', { status: 503, retryable: true });
                default:
                    break;
            }
        }
        const value = typeof rule.respond === 'function'
            ? (rule.respond as (userText: string, request: CompletionRequest) => unknown)(userText, request)
            : rule.respond;
        return serialise(value);
    }
}

function matches(rule: ScriptedRule, userText: string, request: CompletionRequest): boolean {
    if (rule.tier && rule.tier !== request.tier) return false;
    if (typeof rule.when === 'string') return userText.includes(rule.when);
    if (rule.when instanceof RegExp) return rule.when.test(userText);
    return rule.when(userText, request);
}

function serialise(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
}
