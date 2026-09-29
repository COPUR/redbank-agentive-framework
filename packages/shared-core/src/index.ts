/**
 * @redbank/shared-core: public API.
 *
 * Layout (hexagonal):
 *   ports/      what the framework needs from the outside world
 *   adapters/   how each port is satisfied (mock/in-process and live implementations)
 *   cognitive/  the Deterministic Sandwich: CognitiveClient, SemanticCache, CostLedger, HitlManager
 *   schema/     shared Zod contracts and the Zod → JSON Schema converter
 *   runtime.ts  composition root (`createRuntime`) that wires adapters from configuration
 */

// Logging & errors
export { ConsoleLogger, logger, silentLogger, parseLogLevel } from './logger';
export type { Logger, LogLevel, LogFields, Redactor, LogSink, ConsoleLoggerOptions } from './logger';
export * from './errors';

// Configuration
export { loadConfig, mockConfig } from './config';
export type { RuntimeConfig, RuntimeMode, AgentMode, StructuredOutputMode, InferenceEngine, GitProviderKind, EnvInput, LoadConfigOptions } from './config';

// Ports
export * from './ports/llm';
export * from './ports/embeddings';
export * from './ports/cache';
export * from './ports/approval';
export * from './ports/events';
export * from './ports/intents';
export * from './ports/activities';
export * from './ports/notifications';
export * from './ports/regulatory';
export * from './ports/git';

// HTTP toolkit (interim service-to-service transport)
export { HttpError, PayloadTooLargeError, RemoteCallError } from './http/errors';
export { ServiceAuth, resolveServiceToken, generateServiceToken, DEV_SERVICE_TOKEN } from './http/service_auth';
export type { ServicePrincipal, ServiceAuthOptions } from './http/service_auth';
export { JsonRouter, createJsonServer, listen, closeServer, header, remoteAddress, sendJson, readBody, resolveStaticFile } from './http/server';
export type { HttpRequestContext, HttpResponse, RouteHandler, JsonServerOptions } from './http/server';
export { TokenBucketRateLimiter, RateLimitedError } from './http/rate_limit';
export type { RateLimiterOptions, RateLimitDecision } from './http/rate_limit';
export { JsonHttpClient } from './http/client';
export type { JsonHttpClientOptions, HttpMethod } from './http/client';
export { createActivityServer } from './http/activity_server';
export type { ActivityServerOptions } from './http/activity_server';
export { HttpActivityInvoker, parseAgentEndpoints } from './http/activity_client';
export type { HttpActivityInvokerOptions } from './http/activity_client';

// Adapters
export { ScriptedLlmProvider } from './adapters/llm/scripted_llm';
export type { ScriptedRule, FailureScript, ScriptedLlmOptions } from './adapters/llm/scripted_llm';
export { OpenAiCompatibleLlmProvider, ENGINE_PROFILES } from './adapters/llm/openai_compatible';
export { TieredLlmProvider } from './adapters/llm/tiered_provider';
export type { TieredLlmProviderOptions } from './adapters/llm/tiered_provider';
export type { OpenAiCompatibleOptions, FetchLike, EngineProfile, CircuitBreakerOptions } from './adapters/llm/openai_compatible';
export { HashingEmbeddingProvider, tokenize, fnv1a } from './adapters/embeddings/hashing_embeddings';
export { OpenAiCompatibleEmbeddingProvider } from './adapters/embeddings/openai_compatible_embeddings';
export type { OpenAiCompatibleEmbeddingOptions } from './adapters/embeddings/openai_compatible_embeddings';
export { InMemoryCacheStore } from './adapters/cache/in_memory_cache_store';
export { PgVectorCacheStore, toVectorLiteral, parseVectorLiteral } from './adapters/cache/pgvector_cache_store';
export type { SqlExecutor, PgVectorCacheStoreOptions } from './adapters/cache/pgvector_cache_store';
export { createSqlExecutor, assertPostgresUrl, redactDatabaseUrl } from './adapters/sql/pg_executor';
export type { SqlConnection, CreateSqlExecutorOptions, PgLikeModule, PgLikePool, PgLikePoolConfig, PgLikeQueryResult } from './adapters/sql/pg_executor';
export { applyMigrations } from './adapters/sql/migrations';
export type { MigrationOptions, MigrationReport } from './adapters/sql/migrations';
export { PendingApprovalRegistry } from './adapters/approval/pending_approvals';
export { AutoApproveGateway } from './adapters/approval/auto_approve';
export type { AutoApproveOptions } from './adapters/approval/auto_approve';
export { RegistryApprovalGateway } from './adapters/approval/registry_gateway';
export {
    SlackApprovalGateway,
    verifySlackSignature,
    signSlackRequest,
    parseSlackInteraction,
    buildSlackMessage,
    escapeMrkdwn
} from './adapters/approval/slack';
export type { SlackApprovalOptions, SlackInteraction } from './adapters/approval/slack';
export { InMemoryEventBus } from './adapters/events/in_memory_bus';
export { KafkaRestEventBus } from './adapters/events/kafka_rest_bus';
export type { KafkaRestEventBusOptions } from './adapters/events/kafka_rest_bus';
export { InMemoryRegulatoryCorpus, resolveCitation, ruleText } from './adapters/regulatory/in_memory_corpus';
export { PgVectorRegulatoryCorpus } from './adapters/regulatory/pgvector_corpus';
export { SimulatedGitProvider } from './adapters/git/simulated_provider';
export type { SimulatedGitProviderOptions } from './adapters/git/simulated_provider';
export { GitHubGitProvider } from './adapters/git/github_provider';
export type { GitHubGitProviderOptions } from './adapters/git/github_provider';
export { LogApprovalNotifier } from './adapters/notifications/log_notifier';
export { SlackApprovalNotifier } from './adapters/notifications/slack_notifier';
export type { SlackNotifierOptions } from './adapters/notifications/slack_notifier';

// Cognitive layer
export { CognitiveClient, IMAGE_MIME_TYPES } from './cognitive/cognitive_client';
export type { AskJsonOptions, AskJsonResult, CognitiveClientDeps, Attachment, ImageAttachment, ImageMimeType } from './cognitive/cognitive_client';
export { vocabularyGrounding, semanticVocabularyGrounding, citationGrounding, numericBounds, consistency, runGroundingChecks, vocabularyFromText, normaliseToken, GENERIC_TOKENS } from './cognitive/grounding';
export type {
    GroundingCheck,
    GroundingIssue,
    GroundingOptions,
    GroundingReport,
    GroundingContext,
    TermReference,
    ReferenceSelector,
    VocabularyGroundingOptions,
    SemanticVocabularyGroundingOptions,
    CanonicalTermMatch,
    CitationGroundingOptions,
    NumericBoundsOptions
} from './cognitive/grounding';
export { SemanticCache } from './cognitive/semantic_cache';
export type { CacheLookup, SemanticCacheOptions, RememberMeta } from './cognitive/semantic_cache';
export { CostLedger } from './cognitive/cost_ledger';
export type { CostRecord, CostTotals } from './cognitive/cost_ledger';
export { HitlManager } from './cognitive/hitl_manager';
export type { HitlPolicy, HitlManagerDeps } from './cognitive/hitl_manager';
export { buildJsonSystemPrompt, amendMessagesWithError, extractJsonCandidate, summariseZodError } from './cognitive/prompting';

// Knowledge: ubiquitous language, skills, prefill
export {
    InMemoryUbiquitousLanguage,
    catalogueGlossary,
    GlossaryTermSchema,
    TermKindSchema,
    TermSourceSchema,
    TERM_KINDS,
    TERM_SOURCES,
    termKey,
    normaliseTerm,
    identifierTokens,
    mergeTerm,
    vocabularyOf,
    byTerm
} from './knowledge/ubiquitous_language';
export type { UbiquitousLanguage, GlossaryTerm, TermKind, TermSource, TermQuery, LearnReport } from './knowledge/ubiquitous_language';
export { SqlUbiquitousLanguage } from './knowledge/sql_language';
export { SKILL_CATALOGUE, skillsFor, skillById, assertSkillCoverage, renderSkills } from './knowledge/skills';
export type { Skill, SkillKind } from './knowledge/skills';
export { buildDomainPrefill, GlossaryExtractionSchema, BoundaryAnalysisSchema, renderBoundaryAnalysis } from './knowledge/prefill';
export type { DomainPrefillInput, GlossaryExtraction, BoundaryAnalysis } from './knowledge/prefill';
export { InMemoryVocabularyIndex, VocabularyIndexBase, termDocument, documentFingerprint, queryTokens, prepareQuery, lexicalScore, termWords, wordWeights, reciprocalRankFusion, RRF_K } from './knowledge/vocabulary_index';
export type { VocabularyIndex, VocabularyMatch, VocabularySearchOptions, VocabularyDocument, IndexReport, PreparedQuery } from './knowledge/vocabulary_index';
export { PgVectorVocabularyIndex } from './knowledge/pgvector_vocabulary_index';
export type { PgVectorVocabularyIndexOptions } from './knowledge/pgvector_vocabulary_index';
export { VocabularyMatcher, renderRelevantVocabulary, describeTerms } from './knowledge/prompt_matching';
export type { VocabularyMatcherOptions, PromptMatch } from './knowledge/prompt_matching';

// Schemas
export { zodToJsonSchema } from './schema/json_schema';
export type { JsonSchema } from './schema/json_schema';
export * from './schema/domain';
export * from './schema/domains';

// Observability
export { metrics, MetricsRegistry, Counter, Gauge, Histogram, DEFAULT_BUCKETS, METRICS_CONTENT_TYPE } from './metrics';
export type { Labels } from './metrics';

// Utilities
export { writeFileMap } from './util/file_map';
export type { FileMapEntry } from './util/file_map';

// Composition root
export { createRuntime } from './runtime';
export type { Runtime, RuntimeOptions } from './runtime';
export { bootstrapAgent, waitForSignal } from './bootstrap';
export type { BootstrapOptions, AgentMainResult, AgentOutcome } from './bootstrap';
