import { AutoApproveGateway } from './adapters/approval/auto_approve';
import { PendingApprovalRegistry } from './adapters/approval/pending_approvals';
import { RegistryApprovalGateway } from './adapters/approval/registry_gateway';
import { SlackApprovalGateway } from './adapters/approval/slack';
import { InMemoryCacheStore } from './adapters/cache/in_memory_cache_store';
import { PgVectorCacheStore, type SqlExecutor } from './adapters/cache/pgvector_cache_store';
import { HashingEmbeddingProvider } from './adapters/embeddings/hashing_embeddings';
import { OpenAiCompatibleEmbeddingProvider } from './adapters/embeddings/openai_compatible_embeddings';
import { InMemoryEventBus } from './adapters/events/in_memory_bus';
import { KafkaRestEventBus } from './adapters/events/kafka_rest_bus';
import { LogApprovalNotifier } from './adapters/notifications/log_notifier';
import { SlackApprovalNotifier } from './adapters/notifications/slack_notifier';
import { InMemoryRegulatoryCorpus } from './adapters/regulatory/in_memory_corpus';
import { PgVectorRegulatoryCorpus } from './adapters/regulatory/pgvector_corpus';
import { OpenAiCompatibleLlmProvider, type FetchLike } from './adapters/llm/openai_compatible';
import { TieredLlmProvider } from './adapters/llm/tiered_provider';
import { ScriptedLlmProvider, type ScriptedRule } from './adapters/llm/scripted_llm';
import { CognitiveClient } from './cognitive/cognitive_client';
import { CostLedger } from './cognitive/cost_ledger';
import { HitlManager, type HitlPolicy } from './cognitive/hitl_manager';
import { SemanticCache } from './cognitive/semantic_cache';
import type { RuntimeConfig } from './config';
import { ConfigError } from './errors';
import { resolveServiceToken } from './http/service_auth';
import { PgVectorVocabularyIndex } from './knowledge/pgvector_vocabulary_index';
import { VocabularyMatcher } from './knowledge/prompt_matching';
import { SqlUbiquitousLanguage } from './knowledge/sql_language';
import { InMemoryUbiquitousLanguage, type UbiquitousLanguage } from './knowledge/ubiquitous_language';
import { InMemoryVocabularyIndex, type VocabularyIndex } from './knowledge/vocabulary_index';
import { ConsoleLogger, type Logger, type Redactor } from './logger';
import type { ApprovalGateway } from './ports/approval';
import type { SemanticCacheStore } from './ports/cache';
import type { EmbeddingProvider } from './ports/embeddings';
import type { EventBus } from './ports/events';
import type { LlmProvider } from './ports/llm';
import type { ApprovalNotifier } from './ports/notifications';
import type { RegulatoryCorpus } from './ports/regulatory';

export interface RuntimeOptions {
    /** Fixtures for the scripted provider (mock mode). Ignored in live mode. */
    mockRules?: ScriptedRule[];
    /** Applied to every log line. Wire `Sanitizer.maskPii` from @redbank/security-lib here. */
    redactor?: Redactor;
    /** Custom fetch (tests, proxies). */
    fetchImpl?: FetchLike;
    /** Database access for the pgvector cache store (live mode). */
    sqlExecutor?: SqlExecutor;
    /** Share one registry between the HITL gateway and the HTTP callback that resolves approvals. */
    approvalRegistry?: PendingApprovalRegistry;
    hitlPolicy?: Partial<HitlPolicy>;
    /** Full overrides for advanced composition and tests. */
    provider?: LlmProvider;
    embeddings?: EmbeddingProvider;
    cacheStore?: SemanticCacheStore;
    approvalGateway?: ApprovalGateway;
    notifier?: ApprovalNotifier;
    events?: EventBus;
    language?: UbiquitousLanguage;
    vocabularyIndex?: VocabularyIndex;
    regulatory?: RegulatoryCorpus;
    logger?: Logger;
}

export interface Runtime {
    config: RuntimeConfig;
    logger: Logger;
    provider: LlmProvider;
    embeddings: EmbeddingProvider;
    cache: SemanticCache;
    costs: CostLedger;
    cognitive: CognitiveClient;
    approvals: PendingApprovalRegistry;
    approvalGateway: ApprovalGateway;
    hitl: HitlManager;
    /** Fire-and-forget "a human is needed" channel used by durable workflows. */
    notifier: ApprovalNotifier;
    events: EventBus;
    /** Ubiquitous language of the domains (prompt prefill, grounding, learning). */
    language: UbiquitousLanguage;
    /** The language embedded: prompt matching before inference, nearest canonical term during grounding. */
    vocabulary: VocabularyMatcher;
    /** Regulatory rules (retrieval-augmented compliance, citation grounding). */
    regulatory: RegulatoryCorpus;
    /** Bearer token for service-to-service calls (the development token in mock mode). */
    serviceToken: string;
    /** Database access handed in by the application, for adapters that need it (kill switch memory freeze). */
    sql?: SqlExecutor;
    /** Custom fetch handed in by the application (tests, proxies); adapters built on the runtime reuse it. */
    fetchImpl?: FetchLike;
    /** Human-readable summary of which adapter backs each port. */
    describe(): Record<string, string>;
    close(): Promise<void>;
}

const HASHING_DIMENSIONS = 256;

/**
 * Composition root. Builds every port's adapter from configuration:
 *
 * | Port            | mock mode                | live mode                                              |
 * |-----------------|--------------------------|--------------------------------------------------------|
 * | LlmProvider     | ScriptedLlmProvider      | OpenAiCompatibleLlmProvider (vLLM)                     |
 * | Embeddings      | HashingEmbeddingProvider | OpenAiCompatibleEmbeddingProvider or hashing fallback  |
 * | Cache store     | InMemoryCacheStore       | PgVectorCacheStore when DATABASE_URL + sqlExecutor      |
 * | ApprovalGateway | AutoApproveGateway       | Slack when configured, otherwise registry callback      |
 * | Notifier        | LogApprovalNotifier      | SlackApprovalNotifier when configured, otherwise log    |
 * | EventBus        | InMemoryEventBus         | KafkaRestEventBus when KAFKA_REST_URL, else in-memory   |
 * | Language        | InMemoryUbiquitousLanguage | SqlUbiquitousLanguage when DATABASE_URL + sqlExecutor |
 * | VocabularyIndex | InMemoryVocabularyIndex  | PgVectorVocabularyIndex when DATABASE_URL + sqlExecutor |
 * | Regulatory      | InMemoryRegulatoryCorpus | PgVectorRegulatoryCorpus when DATABASE_URL + sqlExecutor|
 */
export function createRuntime(config: RuntimeConfig, options: RuntimeOptions = {}): Runtime {
    const logger: Logger =
        options.logger ?? new ConsoleLogger({ level: config.logLevel, redactor: options.redactor, context: { agent: config.agentId } });
    const live = config.mode === 'live';
    const notes: Record<string, string> = { mode: config.mode };

    // --- Inference -----------------------------------------------------------
    let provider: LlmProvider;
    if (options.provider) {
        provider = options.provider;
    } else if (live) {
        provider = new OpenAiCompatibleLlmProvider({
            engine: config.inference.engine,
            baseUrl: config.inference.baseUrl,
            apiKey: config.inference.apiKey,
            models: config.inference.models,
            timeoutMs: config.inference.timeoutMs,
            structuredOutput: config.inference.structuredOutput,
            circuitBreaker: config.inference.circuitBreaker,
            fetchImpl: options.fetchImpl,
            logger
        });
    } else {
        provider = new ScriptedLlmProvider(options.mockRules ?? [], { logger });
    }
    // Local first, cloud second (ADR 0013): the escalation tier exists only when the deployment opted in.
    const cloud = config.inference.cloud;
    if (cloud && !options.provider) {
        if (live) {
            if (!options.redactor) throw new ConfigError('CLOUD_LLM_ALLOWED=true needs a redactor on the runtime (createRuntime({ redactor })) so no unmasked text leaves the bank');
            const external = new OpenAiCompatibleLlmProvider({
                engine: 'generic',
                baseUrl: cloud.baseUrl,
                apiKey: cloud.apiKey,
                models: { cloud: cloud.model },
                timeoutMs: config.inference.timeoutMs,
                structuredOutput: config.inference.structuredOutput === 'json_schema' ? 'json_object' : config.inference.structuredOutput,
                circuitBreaker: config.inference.circuitBreaker,
                fetchImpl: options.fetchImpl,
                logger
            });
            provider = new TieredLlmProvider({ local: provider, cloud: external, redactor: options.redactor, logger });
        }
        // Mock mode: the scripted provider answers the cloud tier from rules tagged `tier: 'cloud'`.
        logger.warn(`[Runtime] Cloud escalation tier enabled (${cloud.model} at ${cloud.baseUrl}): used only after the local tiers fail, with redacted text and no images.`);
    }
    notes.llm = provider.name;
    notes.escalation = cloud ? `cloud (${cloud.model})` : 'none';

    // --- Embeddings ----------------------------------------------------------
    let embeddings: EmbeddingProvider;
    if (options.embeddings) {
        embeddings = options.embeddings;
    } else if (live && config.inference.embeddingModel) {
        embeddings = new OpenAiCompatibleEmbeddingProvider({
            baseUrl: config.inference.baseUrl,
            apiKey: config.inference.apiKey,
            model: config.inference.embeddingModel,
            dimensions: config.inference.embeddingDimensions,
            timeoutMs: config.inference.timeoutMs,
            fetchImpl: options.fetchImpl
        });
    } else {
        if (live) logger.warn('[Runtime] VLLM_MODEL_EMBEDDING not set; semantic cache falls back to lexical hashing embeddings.');
        embeddings = new HashingEmbeddingProvider(HASHING_DIMENSIONS);
    }
    notes.embeddings = embeddings.name;

    // --- Cache store ---------------------------------------------------------
    let cacheStore: SemanticCacheStore;
    if (options.cacheStore) {
        cacheStore = options.cacheStore;
    } else if (live && config.cache.databaseUrl && options.sqlExecutor) {
        cacheStore = new PgVectorCacheStore(options.sqlExecutor, { dimensions: embeddings.dimensions });
    } else {
        if (live && config.cache.databaseUrl && !options.sqlExecutor) {
            logger.warn('[Runtime] DATABASE_URL is set but no sqlExecutor was provided; using the in-memory cache store.');
        }
        cacheStore = new InMemoryCacheStore();
    }
    notes.cacheStore = cacheStore.name;

    const cache = new SemanticCache(cacheStore, embeddings, { similarityThreshold: config.cache.similarityThreshold, maxAgeMs: config.cache.ttlMs, logger });
    const costs = new CostLedger(config.pricingPer1kUsd, logger);
    const cognitive = new CognitiveClient({
        agentId: config.agentId,
        provider,
        cache,
        costs,
        logger,
        defaultMaxRetries: config.inference.maxRetries,
        defaultEscalateTo: cloud ? 'cloud' : undefined,
        structuredOutput: config.inference.structuredOutput
    });

    // --- Knowledge: ubiquitous language and regulatory corpus ----------------
    const sqlBacked = live && Boolean(config.cache.databaseUrl) && options.sqlExecutor !== undefined;
    const language: UbiquitousLanguage = options.language ?? (sqlBacked ? new SqlUbiquitousLanguage(options.sqlExecutor!, { logger }) : new InMemoryUbiquitousLanguage());
    notes.language = language.name;
    const vocabularyIndex: VocabularyIndex = options.vocabularyIndex ?? (sqlBacked ? new PgVectorVocabularyIndex(options.sqlExecutor!, embeddings, { dimensions: embeddings.dimensions, logger }) : new InMemoryVocabularyIndex(embeddings));
    const vocabulary = new VocabularyMatcher({ language, index: vocabularyIndex, logger });
    notes.vocabularyIndex = vocabularyIndex.name;
    const regulatory: RegulatoryCorpus = options.regulatory ?? (sqlBacked ? new PgVectorRegulatoryCorpus(options.sqlExecutor!, embeddings, { logger }) : new InMemoryRegulatoryCorpus(embeddings));
    notes.regulatory = regulatory.name;

    // --- Events --------------------------------------------------------------
    let events: EventBus;
    if (options.events) {
        events = options.events;
    } else if (live && config.integrations.kafka) {
        events = new KafkaRestEventBus({ baseUrl: config.integrations.kafka.restUrl, token: config.integrations.kafka.token, producer: config.agentId, fetchImpl: options.fetchImpl, logger });
    } else {
        if (live) logger.warn('[Runtime] Live mode without KAFKA_REST_URL: events stay in-process (not delivered to other services).');
        events = new InMemoryEventBus({ producer: config.agentId, logger });
    }
    notes.events = events.name;

    // --- Approvals -----------------------------------------------------------
    const approvals = options.approvalRegistry ?? new PendingApprovalRegistry();
    let approvalGateway: ApprovalGateway;
    if (options.approvalGateway) {
        approvalGateway = options.approvalGateway;
    } else if (live && config.hitl.slackWebhookUrl) {
        approvalGateway = new SlackApprovalGateway({
            webhookUrl: config.hitl.slackWebhookUrl,
            registry: approvals,
            decisionTimeoutMs: config.hitl.decisionTimeoutMs,
            channelLabel: '#architecture-cab',
            fetchImpl: options.fetchImpl,
            logger
        });
    } else if (live) {
        approvalGateway = new RegistryApprovalGateway({
            registry: approvals,
            decisionTimeoutMs: config.hitl.decisionTimeoutMs,
            callbackHint: `${config.gateway.publicUrl}/v1/approvals/{requestId}`,
            logger
        });
    } else {
        approvalGateway = new AutoApproveGateway({ delayMs: config.hitl.autoApproveDelayMs, logger });
    }
    notes.approvals = approvalGateway.name;

    let notifier: ApprovalNotifier;
    if (options.notifier) {
        notifier = options.notifier;
    } else if (config.hitl.slackWebhookUrl) {
        notifier = new SlackApprovalNotifier({ webhookUrl: config.hitl.slackWebhookUrl, channelLabel: '#architecture-cab', fetchImpl: options.fetchImpl, logger });
    } else {
        notifier = new LogApprovalNotifier(logger);
    }
    notes.notifier = notifier.name;

    // --- Service-to-service auth ---------------------------------------------
    const serviceToken = resolveServiceToken(config.services.internalToken, config.mode, (message) => logger.warn(message));

    // Live mode never lets an unverified approval through, whatever the gateway produced.
    const hitl = new HitlManager({
        agentId: config.agentId,
        gateway: approvalGateway,
        logger,
        policy: { humanRequiredFrom: config.hitl.humanRequiredFrom, requireVerifiedEvidence: live, ...options.hitlPolicy },
        events
    });

    logger.info(`[Runtime] ${config.agentId} initialised in ${config.mode.toUpperCase()} mode`, notes);

    return {
        config,
        logger,
        provider,
        embeddings,
        cache,
        costs,
        cognitive,
        approvals,
        approvalGateway,
        hitl,
        notifier,
        events,
        language,
        vocabulary,
        regulatory,
        serviceToken,
        sql: options.sqlExecutor,
        fetchImpl: options.fetchImpl,
        describe: () => ({ ...notes }),
        close: async () => {
            approvals.abortAll('Runtime closed');
            await events.close();
        }
    };
}
