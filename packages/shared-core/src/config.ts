import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConfigError } from './errors';
import { parseAgentEndpoints } from './http/activity_client';
import type { LogLevel } from './logger';
import type { LocalModelTier, ModelTier } from './ports/llm';
import type { RiskLevel } from './ports/approval';

/**
 * Runtime configuration, loaded from environment variables and validated with Zod.
 * See `.env.example` and docs/CONFIGURATION.md for the reference of every variable.
 */

export type RuntimeMode = 'mock' | 'live';
export type StructuredOutputMode = 'none' | 'json_object' | 'json_schema';
/** Inference engine behind the OpenAI-compatible endpoint; selects engine-specific request parameters. */
export type InferenceEngine = 'vllm' | 'sglang' | 'generic';
export type GitProviderKind = 'simulated' | 'github';
/** `demo` runs the app's self-contained scenario and exits; `serve` keeps the process up as a network service. */
export type AgentMode = 'demo' | 'serve';

export interface RuntimeConfig {
    mode: RuntimeMode;
    agentId: string;
    logLevel: LogLevel;
    inference: {
        engine: InferenceEngine;
        baseUrl: string;
        apiKey?: string;
        models: Record<LocalModelTier, string>;
        /**
         * Optional escalation tier on an external endpoint (ADR 0013). Present only when
         * `CLOUD_LLM_ALLOWED=true`; the local tiers are always tried first.
         */
        cloud?: { baseUrl: string; apiKey?: string; model: string };
        embeddingModel?: string;
        /** Must match the configured embedding model (and the pgvector column). */
        embeddingDimensions: number;
        structuredOutput: StructuredOutputMode;
        timeoutMs: number;
        maxRetries: number;
        /** Consecutive transport failures that open the circuit, and how long it stays open. */
        circuitBreaker: { failures: number; resetMs: number };
    };
    /** USD per 1K tokens, per tier. Used for cost attribution, not billing. */
    pricingPer1kUsd: Record<ModelTier, number>;
    cache: {
        similarityThreshold: number;
        /** Entries older than this are ignored and evicted. */
        ttlMs: number;
        databaseUrl?: string;
    };
    hitl: {
        slackWebhookUrl?: string;
        slackSigningSecret?: string;
        autoApproveDelayMs: number;
        decisionTimeoutMs: number;
        /** Risk level from which a human decision is required; lower levels are approved by policy. */
        humanRequiredFrom: RiskLevel;
    };
    gateway: {
        port: number;
        publicUrl: string;
        /** Always true in live mode; can only be relaxed in mock mode. */
        requireDpop: boolean;
        /** RFC 7638 thumbprints of the client keys allowed to call the gateway. Empty = any key (mock mode only). */
        allowedJkts: string[];
        /** Token bucket per caller on the /v1 routes; `trustProxy` keys anonymous callers by the first X-Forwarded-For hop. */
        rateLimit: { perMinute: number; burst: number; trustProxy: boolean };
        /** Multimodal inputs accepted with an intent (count per intent, decoded bytes per attachment). */
        attachments: { maxCount: number; maxBytes: number };
    };
    /** The human console (HITL queue and observation): a small backend in front of the orchestrator and the fleet's metrics. */
    console: {
        port: number;
        /** Header carrying the SSO identity set by the ingress (default `x-forwarded-user`). */
        userHeader: string;
        /** Trust that header (only behind an identity-aware proxy); decisions are `verified` only then. */
        trustProxyAuth: boolean;
        /** Base URL of the gateway, for its metrics and health (optional). */
        gatewayUrl?: string;
    };
    orchestrator: {
        stateDir: string;
        /** Port of the orchestrator's HTTP API (serve mode). */
        port: number;
    };
    agent: {
        mode: AgentMode;
        /** Port of the agent's activity server (serve mode). */
        port: number;
    };
    /** External systems (live mode). Each block is present only when its variables are set. */
    integrations: {
        jama?: { baseUrl: string; token: string; projectId: number; itemTypeId: number; externalIdField?: string };
        jira?: { baseUrl: string; token: string };
        /** Shared secret Jira signs its webhooks with (Agent 1's `/v1/webhooks/jira`). */
        jiraWebhookSecret?: string;
        kubernetes?: { apiUrl: string; token: string; istioPolicyNamespace: string };
        kafka?: { restUrl: string; clusterId?: string; token?: string };
        /** Source-control provider the orchestrator publishes generated scaffolds to. */
        git: { provider: GitProviderKind; apiUrl: string; token?: string; repository?: string; baseBranch: string; pathPrefix: string };
    };
    /** Service-to-service wiring for the interim HTTP transport. */
    services: {
        /** Shared bearer token for internal calls. Required in live mode; mock mode falls back to a development token. */
        internalToken?: string;
        /** Base URL of the orchestrator API (used by the gateway). */
        orchestratorUrl?: string;
        /** Activity namespace → worker base URL (used by the orchestrator). */
        agentEndpoints: Record<string, string>;
        /** Timeout of one remote activity call. */
        activityTimeoutMs: number;
    };
}

// Environment variables arrive as strings; an empty string means "not set".
const emptyToUndefined = (value: unknown): unknown =>
    typeof value === 'string' && value.trim() === '' ? undefined : value;

const toNumber = (value: unknown): unknown => {
    const cleaned = emptyToUndefined(value);
    return typeof cleaned === 'string' ? Number(cleaned) : cleaned;
};

const toBoolean = (value: unknown): unknown => {
    const cleaned = emptyToUndefined(value);
    if (typeof cleaned !== 'string') return cleaned;
    const normalised = cleaned.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalised)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalised)) return false;
    return cleaned;
};

const envString = <S extends z.ZodTypeAny>(schema: S) => z.preprocess(emptyToUndefined, schema);
const envNumber = <S extends z.ZodTypeAny>(schema: S) => z.preprocess(toNumber, schema);
const envBoolean = <S extends z.ZodTypeAny>(schema: S) => z.preprocess(toBoolean, schema);

const EnvSchema = z.object({
    REDBANK_MODE: envString(z.enum(['mock', 'live']).default('mock')),
    REDBANK_AGENT_ID: envString(z.string().optional()),
    LOG_LEVEL: envString(z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info')),

    INFERENCE_ENGINE: envString(z.enum(['vllm', 'sglang', 'generic']).default('vllm')),
    VLLM_BASE_URL: envString(z.string().url().default('http://vllm.redbank.local:8000/v1')),
    VLLM_API_KEY: envString(z.string().optional()),
    VLLM_MODEL_LLM: envString(z.string().min(1).default('meta-llama/Llama-3.3-70B-Instruct')),
    VLLM_MODEL_SLM: envString(z.string().min(1).default('meta-llama/Llama-3.1-8B-Instruct')),
    VLLM_MODEL_GUARD: envString(z.string().min(1).default('meta-llama/Llama-Guard-3-8B')),
    VLLM_MODEL_VISION: envString(z.string().min(1).default('meta-llama/Llama-3.2-11B-Vision-Instruct')),
    VLLM_MODEL_EMBEDDING: envString(z.string().optional()),
    VLLM_EMBEDDING_DIMENSIONS: envNumber(z.number().int().min(16).default(1_024)),
    VLLM_STRUCTURED_OUTPUT: envString(z.enum(['none', 'json_object', 'json_schema']).default('json_object')),
    VLLM_TIMEOUT_MS: envNumber(z.number().int().positive().default(60_000)),
    LLM_MAX_RETRIES: envNumber(z.number().int().min(1).max(10).default(3)),
    LLM_CIRCUIT_BREAKER_FAILURES: envNumber(z.number().int().min(1).max(1_000).default(5)),
    LLM_CIRCUIT_BREAKER_RESET_MS: envNumber(z.number().int().positive().max(3_600_000).default(30_000)),
    CLOUD_LLM_ALLOWED: envBoolean(z.boolean().default(false)),
    CLOUD_LLM_BASE_URL: envString(z.string().url().optional()),
    CLOUD_LLM_API_KEY: envString(z.string().optional()),
    CLOUD_LLM_MODEL: envString(z.string().min(1).optional()),

    PRICE_PER_1K_LLM: envNumber(z.number().nonnegative().default(0.4)),
    PRICE_PER_1K_SLM: envNumber(z.number().nonnegative().default(0.05)),
    PRICE_PER_1K_GUARD: envNumber(z.number().nonnegative().default(0.05)),
    PRICE_PER_1K_VISION: envNumber(z.number().nonnegative().default(0.1)),
    PRICE_PER_1K_CLOUD: envNumber(z.number().nonnegative().default(3)),

    SEMANTIC_CACHE_THRESHOLD: envNumber(z.number().min(0).max(1).default(0.95)),
    SEMANTIC_CACHE_TTL_MS: envNumber(z.number().int().positive().default(7 * 24 * 60 * 60 * 1_000)),
    DATABASE_URL: envString(z.string().optional()),

    SLACK_WEBHOOK_URL: envString(z.string().url().optional()),
    SLACK_SIGNING_SECRET: envString(z.string().optional()),
    HITL_AUTO_APPROVE_DELAY_MS: envNumber(z.number().int().nonnegative().default(3_000)),
    // Bounded by the largest delay setTimeout accepts (2^31 - 1 ms ≈ 24.8 days).
    HITL_DECISION_TIMEOUT_MS: envNumber(z.number().int().positive().max(2_147_483_647).default(24 * 60 * 60 * 1_000)),
    HITL_HUMAN_REQUIRED_FROM: envString(z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).default('HIGH')),

    GATEWAY_PORT: envNumber(z.number().int().min(0).max(65_535).default(8_080)),
    GATEWAY_PUBLIC_URL: envString(z.string().url().optional()),
    GATEWAY_REQUIRE_DPOP: envBoolean(z.boolean().default(true)),
    GATEWAY_ALLOWED_JKTS: envString(z.string().optional()),
    GATEWAY_RATE_LIMIT_PER_MINUTE: envNumber(z.number().int().min(1).max(1_000_000).default(120)),
    GATEWAY_RATE_LIMIT_BURST: envNumber(z.number().int().min(1).max(1_000_000).optional()),
    GATEWAY_TRUST_PROXY: envBoolean(z.boolean().default(false)),
    GATEWAY_MAX_ATTACHMENTS: envNumber(z.number().int().min(0).max(32).default(4)),
    GATEWAY_MAX_ATTACHMENT_BYTES: envNumber(z.number().int().min(1_024).max(50_000_000).default(1_500_000)),

    CONSOLE_PORT: envNumber(z.number().int().min(0).max(65_535).default(8_083)),
    CONSOLE_USER_HEADER: envString(z.string().min(1).regex(/^[A-Za-z0-9-]+$/).default('x-forwarded-user')),
    CONSOLE_TRUST_PROXY_AUTH: envBoolean(z.boolean().default(false)),
    GATEWAY_URL: envString(z.string().url().optional()),
    WORKFLOW_STATE_DIR: envString(z.string().min(1).default('.state/workflows')),
    ORCHESTRATOR_PORT: envNumber(z.number().int().min(0).max(65_535).default(8_082)),
    ORCHESTRATOR_URL: envString(z.string().url().optional()),

    AGENT_MODE: envString(z.enum(['demo', 'serve']).default('demo')),
    AGENT_PORT: envNumber(z.number().int().min(0).max(65_535).default(8_081)),
    AGENT_ENDPOINTS: envString(z.string().optional()),
    INTERNAL_SERVICE_TOKEN: envString(z.string().min(16).optional()),
    ACTIVITY_TIMEOUT_MS: envNumber(z.number().int().positive().max(2_147_483_647).default(120_000)),
    // Legacy alias of AGENT_MODE=serve for the gateway.
    GATEWAY_KEEP_ALIVE: envBoolean(z.boolean().default(false)),

    JAMA_BASE_URL: envString(z.string().url().optional()),
    JAMA_API_TOKEN: envString(z.string().optional()),
    JAMA_PROJECT_ID: envNumber(z.number().int().positive().optional()),
    JAMA_ITEM_TYPE_ID: envNumber(z.number().int().positive().optional()),
    JAMA_EXTERNAL_ID_FIELD: envString(z.string().optional()),
    JIRA_BASE_URL: envString(z.string().url().optional()),
    JIRA_API_TOKEN: envString(z.string().optional()),
    JIRA_WEBHOOK_SECRET: envString(z.string().min(8).optional()),
    KUBERNETES_API_URL: envString(z.string().url().optional()),
    KUBERNETES_TOKEN: envString(z.string().optional()),
    KUBERNETES_TOKEN_FILE: envString(z.string().optional()),
    ISTIO_POLICY_NAMESPACE: envString(z.string().min(1).default('istio-system')),
    KAFKA_REST_URL: envString(z.string().url().optional()),
    KAFKA_CLUSTER_ID: envString(z.string().optional()),
    KAFKA_REST_TOKEN: envString(z.string().optional()),
    GIT_PROVIDER: envString(z.enum(['simulated', 'github']).default('simulated')),
    GIT_API_URL: envString(z.string().url().default('https://api.github.com')),
    GIT_TOKEN: envString(z.string().optional()),
    GIT_REPOSITORY: envString(z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name').optional()),
    GIT_BASE_BRANCH: envString(z.string().min(1).default('main')),
    GIT_SCAFFOLD_PATH: envString(z.string().regex(/^[A-Za-z0-9_./-]*$/).default('services'))
});

export type EnvInput = Partial<Record<keyof z.input<typeof EnvSchema>, string | undefined>>;

export interface LoadConfigOptions {
    /** Default agent id when REDBANK_AGENT_ID is not set (each app passes its own name). */
    defaultAgentId?: string;
}

/**
 * Loads and validates configuration. Throws `ConfigError` listing every
 * offending variable when the environment is invalid.
 */
export function loadConfig(env: NodeJS.ProcessEnv | EnvInput = process.env, options: LoadConfigOptions = {}): RuntimeConfig {
    const parsed = EnvSchema.safeParse(env);
    if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
        throw new ConfigError(`Invalid configuration:\n  - ${problems.join('\n  - ')}`, parsed.error);
    }
    const e = parsed.data;
    const port = e.GATEWAY_PORT;
    const integrations = resolveIntegrations(e);
    if (e.CLOUD_LLM_ALLOWED && !(e.CLOUD_LLM_BASE_URL && e.CLOUD_LLM_MODEL)) {
        throw new ConfigError('Invalid configuration:\n  - CLOUD_LLM_ALLOWED=true needs CLOUD_LLM_BASE_URL and CLOUD_LLM_MODEL (the escalation tier of ADR 0013)');
    }

    return {
        mode: e.REDBANK_MODE,
        agentId: e.REDBANK_AGENT_ID ?? options.defaultAgentId ?? 'redbank-agent',
        logLevel: e.LOG_LEVEL,
        inference: {
            engine: e.INFERENCE_ENGINE,
            baseUrl: e.VLLM_BASE_URL.replace(/\/+$/, ''),
            apiKey: e.VLLM_API_KEY,
            models: { llm: e.VLLM_MODEL_LLM, slm: e.VLLM_MODEL_SLM, guard: e.VLLM_MODEL_GUARD, vision: e.VLLM_MODEL_VISION },
            cloud: e.CLOUD_LLM_ALLOWED ? { baseUrl: e.CLOUD_LLM_BASE_URL!.replace(/\/+$/, ''), apiKey: e.CLOUD_LLM_API_KEY, model: e.CLOUD_LLM_MODEL! } : undefined,
            embeddingModel: e.VLLM_MODEL_EMBEDDING,
            embeddingDimensions: e.VLLM_EMBEDDING_DIMENSIONS,
            structuredOutput: e.VLLM_STRUCTURED_OUTPUT,
            timeoutMs: e.VLLM_TIMEOUT_MS,
            maxRetries: e.LLM_MAX_RETRIES,
            circuitBreaker: { failures: e.LLM_CIRCUIT_BREAKER_FAILURES, resetMs: e.LLM_CIRCUIT_BREAKER_RESET_MS }
        },
        pricingPer1kUsd: { llm: e.PRICE_PER_1K_LLM, slm: e.PRICE_PER_1K_SLM, guard: e.PRICE_PER_1K_GUARD, vision: e.PRICE_PER_1K_VISION, cloud: e.PRICE_PER_1K_CLOUD },
        cache: {
            similarityThreshold: e.SEMANTIC_CACHE_THRESHOLD,
            ttlMs: e.SEMANTIC_CACHE_TTL_MS,
            databaseUrl: e.DATABASE_URL
        },
        hitl: {
            slackWebhookUrl: e.SLACK_WEBHOOK_URL,
            slackSigningSecret: e.SLACK_SIGNING_SECRET,
            autoApproveDelayMs: e.HITL_AUTO_APPROVE_DELAY_MS,
            decisionTimeoutMs: e.HITL_DECISION_TIMEOUT_MS,
            humanRequiredFrom: e.HITL_HUMAN_REQUIRED_FROM
        },
        gateway: {
            port,
            publicUrl: (e.GATEWAY_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
            // DPoP can only be switched off for local experiments in mock mode.
            requireDpop: e.REDBANK_MODE === 'live' ? true : e.GATEWAY_REQUIRE_DPOP,
            allowedJkts: (e.GATEWAY_ALLOWED_JKTS ?? '')
                .split(',')
                .map((value) => value.trim())
                .filter((value) => value.length > 0),
            rateLimit: { perMinute: e.GATEWAY_RATE_LIMIT_PER_MINUTE, burst: e.GATEWAY_RATE_LIMIT_BURST ?? e.GATEWAY_RATE_LIMIT_PER_MINUTE, trustProxy: e.GATEWAY_TRUST_PROXY },
            attachments: { maxCount: e.GATEWAY_MAX_ATTACHMENTS, maxBytes: e.GATEWAY_MAX_ATTACHMENT_BYTES }
        },
        console: {
            port: e.CONSOLE_PORT,
            userHeader: e.CONSOLE_USER_HEADER.toLowerCase(),
            trustProxyAuth: e.CONSOLE_TRUST_PROXY_AUTH,
            gatewayUrl: e.GATEWAY_URL?.replace(/\/+$/, '')
        },
        orchestrator: {
            stateDir: e.WORKFLOW_STATE_DIR,
            port: e.ORCHESTRATOR_PORT
        },
        integrations,
        agent: {
            mode: e.GATEWAY_KEEP_ALIVE ? 'serve' : e.AGENT_MODE,
            port: e.AGENT_PORT
        },
        services: {
            internalToken: e.INTERNAL_SERVICE_TOKEN,
            orchestratorUrl: e.ORCHESTRATOR_URL?.replace(/\/+$/, ''),
            agentEndpoints: parseAgentEndpoints(e.AGENT_ENDPOINTS),
            activityTimeoutMs: e.ACTIVITY_TIMEOUT_MS
        }
    };
}

function resolveIntegrations(e: z.infer<typeof EnvSchema>): RuntimeConfig['integrations'] {
    const problems: string[] = [];
    const integrations: RuntimeConfig['integrations'] = {
        git: { provider: e.GIT_PROVIDER, apiUrl: e.GIT_API_URL.replace(/\/+$/, ''), token: e.GIT_TOKEN, repository: e.GIT_REPOSITORY, baseBranch: e.GIT_BASE_BRANCH, pathPrefix: e.GIT_SCAFFOLD_PATH.replace(/^\/+|\/+$/g, '') }
    };
    if (e.JIRA_WEBHOOK_SECRET) integrations.jiraWebhookSecret = e.JIRA_WEBHOOK_SECRET;
    if (e.GIT_PROVIDER === 'github' && !(e.GIT_TOKEN && e.GIT_REPOSITORY)) {
        problems.push('GIT_PROVIDER=github needs GIT_TOKEN and GIT_REPOSITORY (owner/name)');
    }

    if (e.JAMA_BASE_URL || e.JAMA_API_TOKEN || e.JAMA_PROJECT_ID || e.JAMA_ITEM_TYPE_ID) {
        if (e.JAMA_BASE_URL && e.JAMA_API_TOKEN && e.JAMA_PROJECT_ID && e.JAMA_ITEM_TYPE_ID) {
            integrations.jama = { baseUrl: e.JAMA_BASE_URL.replace(/\/+$/, ''), token: e.JAMA_API_TOKEN, projectId: e.JAMA_PROJECT_ID, itemTypeId: e.JAMA_ITEM_TYPE_ID, externalIdField: e.JAMA_EXTERNAL_ID_FIELD };
        } else {
            problems.push('Jama needs JAMA_BASE_URL, JAMA_API_TOKEN, JAMA_PROJECT_ID and JAMA_ITEM_TYPE_ID together');
        }
    }
    if (e.JIRA_BASE_URL || e.JIRA_API_TOKEN) {
        if (e.JIRA_BASE_URL && e.JIRA_API_TOKEN) integrations.jira = { baseUrl: e.JIRA_BASE_URL.replace(/\/+$/, ''), token: e.JIRA_API_TOKEN };
        else problems.push('Jira needs JIRA_BASE_URL and JIRA_API_TOKEN together');
    }
    if (e.KUBERNETES_API_URL || e.KUBERNETES_TOKEN || e.KUBERNETES_TOKEN_FILE) {
        let token = e.KUBERNETES_TOKEN;
        if (!token && e.KUBERNETES_TOKEN_FILE) {
            try {
                token = readFileSync(e.KUBERNETES_TOKEN_FILE, 'utf8').trim();
            } catch (error) {
                problems.push(`KUBERNETES_TOKEN_FILE cannot be read: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (e.KUBERNETES_API_URL && token) integrations.kubernetes = { apiUrl: e.KUBERNETES_API_URL.replace(/\/+$/, ''), token, istioPolicyNamespace: e.ISTIO_POLICY_NAMESPACE };
        else if (problems.length === 0) problems.push('Kubernetes needs KUBERNETES_API_URL and KUBERNETES_TOKEN (or KUBERNETES_TOKEN_FILE) together');
    }
    if (e.KAFKA_REST_URL || e.KAFKA_CLUSTER_ID || e.KAFKA_REST_TOKEN) {
        if (e.KAFKA_REST_URL) integrations.kafka = { restUrl: e.KAFKA_REST_URL.replace(/\/+$/, ''), clusterId: e.KAFKA_CLUSTER_ID, token: e.KAFKA_REST_TOKEN };
        else problems.push('Kafka needs KAFKA_REST_URL');
    }
    if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    return integrations;
}

/** Convenience for tests and scripts: a fully-specified, silent, mock-mode configuration. */
export function mockConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
    const base = loadConfig(
        { REDBANK_MODE: 'mock', HITL_AUTO_APPROVE_DELAY_MS: '0', LOG_LEVEL: 'silent' },
        { defaultAgentId: 'test-agent' }
    );
    return { ...base, ...overrides };
}
