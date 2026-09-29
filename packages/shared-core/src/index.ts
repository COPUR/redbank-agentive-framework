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
export type { RuntimeConfig, RuntimeMode, AgentMode, StructuredOutputMode, EnvInput, LoadConfigOptions } from './config';

// Ports
export * from './ports/llm';
export * from './ports/embeddings';
export * from './ports/cache';
export * from './ports/approval';
export * from './ports/events';
export * from './ports/intents';
export * from './ports/activities';
export * from './ports/notifications';

// HTTP toolkit (interim service-to-service transport)
export { HttpError, PayloadTooLargeError, RemoteCallError } from './http/errors';
export { ServiceAuth, resolveServiceToken, generateServiceToken, DEV_SERVICE_TOKEN } from './http/service_auth';
export type { ServicePrincipal, ServiceAuthOptions } from './http/service_auth';
export { JsonRouter, createJsonServer, listen, closeServer, header, sendJson, readBody } from './http/server';
export type { HttpRequestContext, HttpResponse, RouteHandler, JsonServerOptions } from './http/server';
export { JsonHttpClient } from './http/client';
export type { JsonHttpClientOptions, HttpMethod } from './http/client';
export { createActivityServer } from './http/activity_server';
export type { ActivityServerOptions } from './http/activity_server';
export { HttpActivityInvoker, parseAgentEndpoints } from './http/activity_client';
export type { HttpActivityInvokerOptions } from './http/activity_client';

// Adapters
export { ScriptedLlmProvider } from './adapters/llm/scripted_llm';
export type { ScriptedRule, FailureScript, ScriptedLlmOptions } from './adapters/llm/scripted_llm';
export { OpenAiCompatibleLlmProvider } from './adapters/llm/openai_compatible';
export type { OpenAiCompatibleOptions, FetchLike } from './adapters/llm/openai_compatible';
export { HashingEmbeddingProvider, tokenize, fnv1a } from './adapters/embeddings/hashing_embeddings';
export { OpenAiCompatibleEmbeddingProvider } from './adapters/embeddings/openai_compatible_embeddings';
export type { OpenAiCompatibleEmbeddingOptions } from './adapters/embeddings/openai_compatible_embeddings';
export { InMemoryCacheStore } from './adapters/cache/in_memory_cache_store';
export { PgVectorCacheStore, toVectorLiteral, parseVectorLiteral } from './adapters/cache/pgvector_cache_store';
export type { SqlExecutor, PgVectorCacheStoreOptions } from './adapters/cache/pgvector_cache_store';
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
export { LogApprovalNotifier } from './adapters/notifications/log_notifier';
export { SlackApprovalNotifier } from './adapters/notifications/slack_notifier';
export type { SlackNotifierOptions } from './adapters/notifications/slack_notifier';

// Cognitive layer
export { CognitiveClient } from './cognitive/cognitive_client';
export type { AskJsonOptions, AskJsonResult, CognitiveClientDeps } from './cognitive/cognitive_client';
export { SemanticCache } from './cognitive/semantic_cache';
export type { CacheLookup, SemanticCacheOptions, RememberMeta } from './cognitive/semantic_cache';
export { CostLedger } from './cognitive/cost_ledger';
export type { CostRecord, CostTotals } from './cognitive/cost_ledger';
export { HitlManager } from './cognitive/hitl_manager';
export type { HitlPolicy, HitlManagerDeps } from './cognitive/hitl_manager';
export { buildJsonSystemPrompt, amendMessagesWithError, extractJsonCandidate, summariseZodError } from './cognitive/prompting';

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
