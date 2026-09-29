import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { StructuredOutputMode } from '../config';
import { LlmOutputInvalidError, LlmTransportError, type OutputIssue } from '../errors';
import type { Logger } from '../logger';
import { metrics } from '../metrics';
import { IMAGE_ATTACHMENT_TYPES } from '../ports/intents';
import type { ChatMessage, CompletionResult, InferencePriority, LlmProvider, MessageContentPart, ModelTier, TokenUsage } from '../ports/llm';
import { zodToJsonSchema } from '../schema/json_schema';
import type { CostLedger } from './cost_ledger';
import { runGroundingChecks, type GroundingIssue, type GroundingOptions, type GroundingReport } from './grounding';
import { amendMessagesWithError, buildJsonSystemPrompt, extractJsonCandidate, summariseZodError, syntaxIssue } from './prompting';
import type { SemanticCache } from './semantic_cache';

const groundingIssues = metrics.counter('grounding_issues_total', 'Grounding (hallucination) issues raised on model output', ['agent', 'check']);
const groundingOutcomes = metrics.counter('grounding_outcomes_total', 'Outcome of grounded askJson calls', ['agent', 'outcome']);
const escalations = metrics.counter('inference_escalations_total', 'askJson calls escalated from a local tier to another tier', ['agent', 'from', 'to', 'reason']);

/** Same list as the gateway's image attachment types: what comes in at the perimeter is what a vision tier can see. */
export const IMAGE_MIME_TYPES = IMAGE_ATTACHMENT_TYPES;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/** An image handed to a multimodal tier alongside the prompt (base64, never a remote URL: no egress). */
export interface ImageAttachment {
    kind: 'image';
    mimeType: ImageMimeType;
    /** Base64-encoded bytes. */
    data: string;
    name?: string;
    detail?: 'low' | 'high' | 'auto';
}

export type Attachment = ImageAttachment;

export interface AskJsonOptions<T> {
    /** The output contract. Anything that fails it is rejected and retried. */
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    /** Stable name for the contract; part of the cache namespace and the logs. */
    schemaName: string;
    /** Routing tier. `llm` for reasoning, `slm` for extraction, `vision` for images. Defaults to `llm`. */
    tier?: ModelTier;
    /** Extra task instructions for the system prompt. */
    instructions?: string;
    /**
     * Stable domain context placed at the very start of the system prompt (ubiquitous
     * language, skills). Identical across requests of a domain by design, so inference
     * engines with prefix caching reuse its KV cache; part of the cache namespace.
     */
    prefill?: string;
    /**
     * Request-specific knowledge placed at the end of the system prompt, after the stable
     * sections (e.g. the glossary terms matched to this request by `VocabularyMatcher`).
     * Part of the cache key: a different context is a different question.
     */
    context?: string;
    /** Images the model must look at (routed to a multimodal tier by the caller). */
    attachments?: Attachment[];
    /** Hallucination detection: checks run after schema validation. */
    grounding?: GroundingOptions<T>;
    priority?: InferencePriority;
    maxRetries?: number;
    /**
     * Local-first cascade (ADR 0013): when the primary tier has used its retries without a
     * grounded, valid answer, try this tier once more with the whole correction history.
     * Defaults to the client's `defaultEscalateTo` (the `cloud` tier when the deployment
     * enabled it); `false` keeps a call on the local tiers whatever the default.
     */
    escalateTo?: ModelTier | false;
    /** Attempts on the escalation tier (default 1). */
    escalationAttempts?: number;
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
    /** Present when grounding checks were configured. */
    grounding?: GroundingReport;
    /** Present when the answer came from the escalation tier. */
    escalated?: { from: ModelTier; to: ModelTier; reason: 'invalid' | 'ungrounded' };
}

export interface CognitiveClientDeps {
    agentId: string;
    provider: LlmProvider;
    costs: CostLedger;
    logger: Logger;
    cache?: SemanticCache;
    defaultMaxRetries?: number;
    /** Tier the cascade escalates to when the local tiers fail (unset = never escalate). */
    defaultEscalateTo?: ModelTier;
    structuredOutput?: StructuredOutputMode;
    /** Backoff between transport retries; injectable for tests. */
    sleep?: (ms: number) => Promise<void>;
}

const ZERO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimated: false };

/**
 * The "meat" of the Deterministic Sandwich.
 *
 *   1. Semantic cache lookup (exact hash, then embedding similarity) in a namespace
 *      that includes the agent, the schema, the tier and the prefill.
 *   2. Compute-aware routing: the caller picks `slm`, `llm` or `vision`; the provider
 *      maps the tier to a model.
 *   3. Strict JSON contract: the system prompt carries the JSON Schema derived from
 *      the Zod schema; the response is parsed and validated with Zod.
 *   4. Grounding: the validated object is checked against what the model was given
 *      (vocabulary, citations, bounds); ungrounded answers are treated like invalid ones.
 *   5. Self-healing: on malformed JSON, a schema violation or a grounding issue the
 *      *rejected output and the issues are appended to the conversation* and the model
 *      is asked again, up to `maxRetries` attempts. Transport errors are retried
 *      with exponential backoff.
 *   6. Cascade (ADR 0013): when the local tier has spent its attempts, the same
 *      conversation — corrections included — goes once to the escalation tier
 *      (`cloud`, when enabled and the provider serves it) before the call fails or
 *      is reported to a human.
 *   7. FinOps: every attempt is priced and attributed to the agent; cache hits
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

    /** Convenience: a prompt with images on the multimodal model. */
    askVision<T>(prompt: string, options: Omit<AskJsonOptions<T>, 'tier'> & { attachments: Attachment[] }): Promise<AskJsonResult<T>> {
        return this.askJson(prompt, { ...options, tier: 'vision' });
    }

    async askJson<T>(prompt: string, options: AskJsonOptions<T>): Promise<AskJsonResult<T>> {
        const tier = options.tier ?? 'llm';
        const maxRetries = options.maxRetries ?? this.maxRetries;
        const jsonSchema = zodToJsonSchema(options.schema);
        // The namespace carries a hash of the contract (schema + instructions + prefill): a changed
        // schema, task wording or domain vocabulary is a new intent space, never a cache hit on old answers.
        const contractHash = createHash('sha256')
            .update(JSON.stringify(jsonSchema))
            .update('\u0000')
            .update(options.instructions ?? '')
            .update('\u0000')
            .update(options.prefill ?? '')
            .digest('hex')
            .slice(0, 12);
        const namespace = `${this.deps.agentId}:${options.schemaName}:${tier}:${contractHash}`;
        const log = this.deps.logger;
        const attachments = options.attachments ?? [];
        // Images and the request context are part of the question: two prompts with different
        // images, or with different vocabulary matched to them, are different intents.
        const cacheText = [prompt, ...attachments.map((attachment) => `[image ${attachmentDigest(attachment)}]`), ...(options.context?.trim() ? [`[context ${documentDigest(options.context)}]`] : [])].join('\n');
        const groundingContext = { attempt: 0, prompt };
        const checkNames = options.grounding?.checks.map((check) => check.name) ?? [];

        // 1. Semantic cache (a cache outage must never take inference down)
        let lookup: Awaited<ReturnType<SemanticCache['lookup']>> | undefined;
        if (options.cache !== false && this.deps.cache) {
            try {
                lookup = await this.deps.cache.lookup(namespace, cacheText, { exactOnly: options.cache === 'exact' });
            } catch (error) {
                log.warn('[Semantic Cache] Lookup failed; continuing without the cache.', { error });
                lookup = undefined;
            }
            if (lookup?.hit) {
                const validated = options.schema.safeParse(lookup.entry.response);
                const cachedIssues = validated.success && options.grounding ? await runGroundingChecks(options.grounding.checks, validated.data, groundingContext) : [];
                if (validated.success && cachedIssues.length === 0) {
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
                        rawText: JSON.stringify(lookup.entry.response),
                        grounding: options.grounding ? { checks: checkNames, issues: [], rejectedAttempts: 0, grounded: true } : undefined
                    };
                }
                if (!validated.success) {
                    // Stale entry: evict it and continue as a miss *for the current prompt* (its own
                    // hash/embedding), never under the matched entry's key.
                    log.warn('[Semantic Cache] Cached response no longer satisfies the schema; evicting it.', { namespace });
                    try {
                        await this.deps.cache.evict(lookup.entry);
                    } catch (error) {
                        log.warn('[Semantic Cache] Failed to evict stale entry.', { error });
                    }
                } else {
                    // Grounded for its own prompt, not for this one (different input vocabulary): a miss, not an eviction.
                    log.info('[Semantic Cache] Cached response is not grounded for this prompt; asking the model.', { namespace });
                }
                lookup = lookup.embedding ? { hit: false, promptHash: lookup.promptHash, embedding: lookup.embedding } : undefined;
            }
        }

        // 2. Build the contract-carrying conversation: stable prefix first, variable content last
        let messages: ChatMessage[] = [
            { role: 'system', content: buildJsonSystemPrompt(options.schemaName, jsonSchema, options.instructions, options.prefill, options.context) },
            { role: 'user', content: attachments.length > 0 ? withAttachments(prompt, attachments) : prompt }
        ];
        log.info(`[Compute-Aware Router] Routing '${options.schemaName}' to the ${tier.toUpperCase()} tier${attachments.length > 0 ? ` with ${attachments.length} image(s)` : ''}.`);

        // Stages of the cascade: the primary tier with its retries, then (when enabled and served) the
        // escalation tier with the whole correction history.
        const escalateTo = options.escalateTo === false ? undefined : (options.escalateTo ?? this.deps.defaultEscalateTo);
        const canEscalate = escalateTo !== undefined && escalateTo !== tier && attachments.length === 0 && (this.deps.provider.supportsTier?.(escalateTo) ?? true);
        const stages: Array<{ tier: ModelTier; attempts: number }> = [{ tier, attempts: maxRetries }];
        if (canEscalate) stages.push({ tier: escalateTo!, attempts: Math.max(1, options.escalationAttempts ?? 1) });

        let attempts = 0;
        let transportFailures = 0;
        let lastRaw = '';
        let lastIssues: OutputIssue[] = [];
        let costUsd = 0;
        let usage: TokenUsage = { ...ZERO_USAGE };
        let rejectedByGrounding = 0;
        let escalated: AskJsonResult<T>['escalated'];

        for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
            const stage = stages[stageIndex];
            const lastStage = stageIndex === stages.length - 1;
            const budget = attempts + stage.attempts;
            if (stageIndex > 0) {
                const reason = lastIssues.some((issue) => issue.grounding) ? 'ungrounded' : 'invalid';
                escalated = { from: tier, to: stage.tier, reason };
                escalations.inc({ agent: this.deps.agentId, from: tier, to: stage.tier, reason });
                log.warn(`[Cascade] '${options.schemaName}' is still ${reason} after ${attempts} attempt(s) on the ${tier.toUpperCase()} tier; escalating once to the ${stage.tier.toUpperCase()} tier with the correction history.`);
            }

            while (attempts < budget) {
                attempts += 1;
                groundingContext.attempt = attempts;
                let completion: CompletionResult;
                try {
                    completion = await this.deps.provider.complete({
                        tier: stage.tier,
                        messages,
                        temperature: options.temperature,
                        maxTokens: options.maxTokens,
                        priority: options.priority,
                        responseFormat:
                            this.deps.structuredOutput === 'json_schema'
                                ? { type: 'json_schema', name: options.schemaName, schema: jsonSchema }
                                : { type: 'json_object' },
                        metadata: { agentId: this.deps.agentId, purpose: options.schemaName, attempt: attempts, prefixKey: contractHash }
                    });
                } catch (error) {
                    if (error instanceof LlmTransportError && error.retryable && attempts < budget) {
                        transportFailures += 1;
                        const backoffMs = Math.min(2_000, 100 * 2 ** transportFailures);
                        log.warn(`[Recovery Loop] Inference transport failure on attempt ${attempts}/${budget}: ${error.message}. Retrying in ${backoffMs} ms.`);
                        await this.sleep(backoffMs);
                        continue;
                    }
                    throw error;
                }

                const record = this.deps.costs.record({
                    agentId: this.deps.agentId,
                    tier: stage.tier,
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
                    messages = this.reject(messages, completion.text, lastIssues, attempts, budget);
                    continue;
                }
                const validated = options.schema.safeParse(parsed);
                if (!validated.success) {
                    lastIssues = summariseZodError(validated.error);
                    messages = this.reject(messages, completion.text, lastIssues, attempts, budget);
                    continue;
                }

                // 4. Ground the validated answer in what the model was given
                let issues: GroundingIssue[] = [];
                if (options.grounding) {
                    issues = await runGroundingChecks(options.grounding.checks, validated.data, groundingContext);
                    for (const issue of issues) groundingIssues.inc({ agent: this.deps.agentId, check: issue.check });
                    if (issues.length > 0) {
                        lastIssues = issues.map((issue) => ({ path: issue.path, message: issue.message, grounding: true }));
                        if (attempts < budget || !lastStage) {
                            rejectedByGrounding += 1;
                            log.warn(`[Grounding] ${issues.length} ungrounded element(s) in '${options.schemaName}' on attempt ${attempts}/${budget}: ${issues.map((issue) => issue.term ?? issue.path).join(', ')}`);
                            messages = this.reject(messages, completion.text, lastIssues, attempts, budget);
                            continue;
                        }
                        if ((options.grounding.onFailure ?? 'reject') === 'report') {
                            groundingOutcomes.inc({ agent: this.deps.agentId, outcome: 'ungrounded' });
                            log.warn(`[Grounding] '${options.schemaName}' is still ungrounded after ${attempts} attempt(s); returning it for human review (not cached).`);
                            return {
                                data: validated.data,
                                tier: stage.tier,
                                model: completion.model,
                                attempts,
                                cached: false,
                                costUsd,
                                usage,
                                rawText: completion.text,
                                grounding: { checks: checkNames, issues, rejectedAttempts: rejectedByGrounding, grounded: false },
                                escalated
                            };
                        }
                        break;
                    }
                    groundingOutcomes.inc({ agent: this.deps.agentId, outcome: rejectedByGrounding > 0 ? 'repaired' : 'grounded' });
                }

                log.info(`[${stage.tier.toUpperCase()}] Valid '${options.schemaName}' JSON received on attempt ${attempts}.`, { model: completion.model });

                // 5. Remember for next time (grounded answers only)
                if (options.cache !== false && this.deps.cache) {
                    try {
                        await this.deps.cache.remember(namespace, cacheText, validated.data, {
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
                    tier: stage.tier,
                    model: completion.model,
                    attempts,
                    cached: false,
                    costUsd,
                    usage,
                    rawText: completion.text,
                    grounding: options.grounding ? { checks: checkNames, issues: [], rejectedAttempts: rejectedByGrounding, grounded: true } : undefined,
                    escalated
                };
            }
        }

        if (options.grounding && rejectedByGrounding > 0) groundingOutcomes.inc({ agent: this.deps.agentId, outcome: 'rejected' });
        throw new LlmOutputInvalidError(
            `Model output for '${options.schemaName}' failed validation after ${attempts} attempt(s)${escalated ? ` (including the ${escalated.to} tier)` : ''}: ` +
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

function withAttachments(prompt: string, attachments: Attachment[]): MessageContentPart[] {
    return [
        { type: 'text', text: prompt },
        ...attachments.map((attachment): MessageContentPart => ({
            type: 'image_url',
            image_url: { url: `data:${attachment.mimeType};base64,${attachment.data}`, detail: attachment.detail }
        }))
    ];
}

function documentDigest(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function attachmentDigest(attachment: Attachment): string {
    return createHash('sha256').update(attachment.mimeType).update('\u0000').update(attachment.data).digest('hex').slice(0, 16);
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
    const cached = (a.cachedPromptTokens ?? 0) + (b.cachedPromptTokens ?? 0);
    return {
        promptTokens: a.promptTokens + b.promptTokens,
        completionTokens: a.completionTokens + b.completionTokens,
        totalTokens: a.totalTokens + b.totalTokens,
        estimated: a.estimated || b.estimated,
        ...(a.cachedPromptTokens !== undefined || b.cachedPromptTokens !== undefined ? { cachedPromptTokens: cached } : {})
    };
}
