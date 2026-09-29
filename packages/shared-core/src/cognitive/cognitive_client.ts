import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { StructuredOutputMode } from '../config';
import { LlmOutputInvalidError, LlmTransportError, type OutputIssue } from '../errors';
import type { Logger } from '../logger';
import type { ChatMessage, CompletionResult, LlmProvider, ModelTier, TokenUsage } from '../ports/llm';
import { zodToJsonSchema } from '../schema/json_schema';
import type { CostLedger } from './cost_ledger';
import { amendMessagesWithError, buildJsonSystemPrompt, extractJsonCandidate, summariseZodError, syntaxIssue } from './prompting';
import type { SemanticCache } from './semantic_cache';

export interface AskJsonOptions<T> {
    /** The output contract. Anything that fails it is rejected and retried. */
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    /** Stable name for the contract; part of the cache namespace and the logs. */
    schemaName: string;
    /** Routing tier. `llm` for reasoning, `slm` for extraction. Defaults to `llm`. */
    tier?: ModelTier;
    /** Extra task instructions for the system prompt. */
    instructions?: string;
    maxRetries?: number;
    temperature?: number;
    maxTokens?: number;
    /**
     * `true` (default): exact and semantic (similar-prompt) reuse. `'exact'`: reuse only
     * for the identical prompt (control decisions such as compliance verdicts).
     * `false`: never reuse.
     */
    cache?: boolean | 'exact';
}

export interface AskJsonResult<T> {
    data: T;
    tier: ModelTier;
    model: string;
    /** Number of inference attempts actually made (0 on a cache hit). */
    attempts: number;
    cached: boolean;
    /** Similarity of the cache hit (1 for exact matches). */
    similarity?: number;
    costUsd: number;
    usage: TokenUsage;
    rawText: string;
}

export interface CognitiveClientDeps {
    agentId: string;
    provider: LlmProvider;
    costs: CostLedger;
    logger: Logger;
    cache?: SemanticCache;
    defaultMaxRetries?: number;
    structuredOutput?: StructuredOutputMode;
    /** Backoff between transport retries; injectable for tests. */
    sleep?: (ms: number) => Promise<void>;
}

const ZERO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimated: false };

/**
 * The "meat" of the Deterministic Sandwich.
 *
 *   1. Semantic cache lookup (exact hash, then embedding similarity) in a namespace
 *      that includes the agent, the schema and the tier.
 *   2. Compute-aware routing: the caller picks `slm` or `llm`; the provider maps
 *      the tier to a model.
 *   3. Strict JSON contract: the system prompt carries the JSON Schema derived from
 *      the Zod schema; the response is parsed and validated with Zod.
 *   4. Self-healing: on malformed JSON or a schema violation the *rejected output
 *      and the validator's issues are appended to the conversation* and the model
 *      is asked again, up to `maxRetries` attempts. Transport errors are retried
 *      with exponential backoff.
 *   5. FinOps: every attempt is priced and attributed to the agent; cache hits
 *      record the cost avoided.
 */
export class CognitiveClient {
    private readonly maxRetries: number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly deps: CognitiveClientDeps) {
        this.maxRetries = deps.defaultMaxRetries ?? 3;
        this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    get agentId(): string {
        return this.deps.agentId;
    }

    /** Convenience: extraction / classification on the small model. */
    askSlm<T>(prompt: string, options: Omit<AskJsonOptions<T>, 'tier'>): Promise<AskJsonResult<T>> {
        return this.askJson(prompt, { ...options, tier: 'slm' });
    }

    /** Convenience: architectural reasoning on the large model. */
    askLlm<T>(prompt: string, options: Omit<AskJsonOptions<T>, 'tier'>): Promise<AskJsonResult<T>> {
        return this.askJson(prompt, { ...options, tier: 'llm' });
    }

    async askJson<T>(prompt: string, options: AskJsonOptions<T>): Promise<AskJsonResult<T>> {
        const tier = options.tier ?? 'llm';
        const maxRetries = options.maxRetries ?? this.maxRetries;
        const jsonSchema = zodToJsonSchema(options.schema);
        // The namespace carries a hash of the contract (schema + instructions): a changed
        // schema or task wording is a new intent space, never a cache hit on old answers.
        const contractHash = createHash('sha256').update(JSON.stringify(jsonSchema)).update('\u0000').update(options.instructions ?? '').digest('hex').slice(0, 12);
        const namespace = `${this.deps.agentId}:${options.schemaName}:${tier}:${contractHash}`;
        const log = this.deps.logger;

        // 1. Semantic cache (a cache outage must never take inference down)
        let lookup: Awaited<ReturnType<SemanticCache['lookup']>> | undefined;
        if (options.cache !== false && this.deps.cache) {
            try {
                lookup = await this.deps.cache.lookup(namespace, prompt, { exactOnly: options.cache === 'exact' });
            } catch (error) {
                log.warn('[Semantic Cache] Lookup failed; continuing without the cache.', { error });
                lookup = undefined;
            }
            if (lookup?.hit) {
                const validated = options.schema.safeParse(lookup.entry.response);
                if (validated.success) {
                    this.deps.costs.recordCacheHit({ agentId: this.deps.agentId, tier, savedUsd: lookup.entry.costUsd });
                    return {
                        data: validated.data,
                        tier,
                        model: lookup.entry.model,
                        attempts: 0,
                        cached: true,
                        similarity: lookup.similarity,
                        costUsd: 0,
                        usage: ZERO_USAGE,
                        rawText: JSON.stringify(lookup.entry.response)
                    };
                }
                // Stale entry: evict it and continue as a miss *for the current prompt* (its own
                // hash/embedding), never under the matched entry's key.
                log.warn('[Semantic Cache] Cached response no longer satisfies the schema; evicting it.', { namespace });
                try {
                    await this.deps.cache.evict(lookup.entry);
                } catch (error) {
                    log.warn('[Semantic Cache] Failed to evict stale entry.', { error });
                }
                lookup = lookup.embedding
                    ? { hit: false, promptHash: lookup.promptHash, embedding: lookup.embedding }
                    : undefined;
            }
        }

        // 2. Build the contract-carrying conversation
        let messages: ChatMessage[] = [
            { role: 'system', content: buildJsonSystemPrompt(options.schemaName, jsonSchema, options.instructions) },
            { role: 'user', content: prompt }
        ];
        log.info(`[Compute-Aware Router] Routing '${options.schemaName}' to the ${tier.toUpperCase()} tier.`);

        let attempts = 0;
        let transportFailures = 0;
        let lastRaw = '';
        let lastIssues: OutputIssue[] = [];
        let costUsd = 0;
        let usage: TokenUsage = { ...ZERO_USAGE };

        while (attempts < maxRetries) {
            attempts += 1;
            let completion: CompletionResult;
            try {
                completion = await this.deps.provider.complete({
                    tier,
                    messages,
                    temperature: options.temperature,
                    maxTokens: options.maxTokens,
                    responseFormat:
                        this.deps.structuredOutput === 'json_schema'
                            ? { type: 'json_schema', name: options.schemaName, schema: jsonSchema }
                            : { type: 'json_object' },
                    metadata: { agentId: this.deps.agentId, purpose: options.schemaName, attempt: attempts }
                });
            } catch (error) {
                if (error instanceof LlmTransportError && error.retryable && attempts < maxRetries) {
                    transportFailures += 1;
                    const backoffMs = Math.min(2_000, 100 * 2 ** transportFailures);
                    log.warn(`[Recovery Loop] Inference transport failure on attempt ${attempts}/${maxRetries}: ${error.message}. Retrying in ${backoffMs} ms.`);
                    await this.sleep(backoffMs);
                    continue;
                }
                throw error;
            }

            const record = this.deps.costs.record({
                agentId: this.deps.agentId,
                tier,
                model: completion.model,
                purpose: options.schemaName,
                usage: completion.usage
            });
            costUsd += record.costUsd;
            usage = addUsage(usage, completion.usage);
            lastRaw = completion.text;

            // 3. Parse, then validate against the contract
            let parsed: unknown;
            try {
                parsed = JSON.parse(extractJsonCandidate(completion.text));
            } catch (error) {
                lastIssues = syntaxIssue(error);
                messages = this.reject(messages, completion.text, lastIssues, attempts, maxRetries);
                continue;
            }
            const validated = options.schema.safeParse(parsed);
            if (!validated.success) {
                lastIssues = summariseZodError(validated.error);
                messages = this.reject(messages, completion.text, lastIssues, attempts, maxRetries);
                continue;
            }

            log.info(`[${tier.toUpperCase()}] Valid '${options.schemaName}' JSON received on attempt ${attempts}.`, { model: completion.model });

            // 4. Remember for next time
            if (options.cache !== false && this.deps.cache) {
                try {
                    await this.deps.cache.remember(namespace, prompt, validated.data, {
                        model: completion.model,
                        costUsd,
                        promptHash: lookup && !lookup.hit ? lookup.promptHash : undefined,
                        embedding: lookup && !lookup.hit ? lookup.embedding : undefined
                    });
                } catch (error) {
                    log.warn('[Semantic Cache] Failed to store response; continuing without caching.', { error });
                }
            }

            return {
                data: validated.data,
                tier,
                model: completion.model,
                attempts,
                cached: false,
                costUsd,
                usage,
                rawText: completion.text
            };
        }

        throw new LlmOutputInvalidError(
            `Model output for '${options.schemaName}' failed validation after ${attempts} attempt(s): ` +
                lastIssues.map((issue) => `${issue.path || '(root)'}: ${issue.message}`).join('; '),
            { attempts, lastRawOutput: lastRaw, issues: lastIssues }
        );
    }

    private reject(messages: ChatMessage[], rawOutput: string, issues: OutputIssue[], attempt: number, maxRetries: number): ChatMessage[] {
        const summary = issues.map((issue) => `${issue.path || '(root)'}: ${issue.message}`).join('; ');
        this.deps.logger.warn(`[Recovery Loop] Output rejected on attempt ${attempt}/${maxRetries}: ${summary}`);
        if (attempt < maxRetries) {
            this.deps.logger.warn('[Recovery Loop] Amending the prompt with the validator error and retrying.');
        }
        return amendMessagesWithError(messages, rawOutput, issues, attempt);
    }
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
    return {
        promptTokens: a.promptTokens + b.promptTokens,
        completionTokens: a.completionTokens + b.completionTokens,
        totalTokens: a.totalTokens + b.totalTokens,
        estimated: a.estimated || b.estimated
    };
}
