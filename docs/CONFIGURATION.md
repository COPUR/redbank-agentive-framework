# Configuration reference

All configuration is read from environment variables by `loadConfig()` in `@redbank/shared-core`
(`packages/shared-core/src/config.ts`) and validated with Zod. Invalid or out-of-range values fail fast with a
message that lists every offending variable. Empty strings count as unset. `.env.example` in the repository
root mirrors this table.

## Modes

| `REDBANK_MODE` | Inference | Embeddings | Cache store | Approvals | Events | Containment | Service token |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `mock` (default) | Scripted fixtures shipped with each agent | Lexical hashing | In-memory | Auto-approve after `HITL_AUTO_APPROVE_DELAY_MS` (decisions marked *unverified*); workflows notify through the log | In-memory bus | Simulated adapters (report success, record actions) | Development token unless `INTERNAL_SERVICE_TOKEN` is set |
| `live` | OpenAI-compatible endpoint (`VLLM_BASE_URL`) | `VLLM_MODEL_EMBEDDING` if set, else hashing (warning) | pgvector if `DATABASE_URL` **and** a `SqlExecutor` are provided, else in-memory (warning) | Slack if `SLACK_WEBHOOK_URL` is set, else wait for a DPoP-authenticated callback from an allow-listed key, then time out — never auto-approve; unverified approvals are converted into denials | `KafkaRestEventBus` if `KAFKA_REST_URL` is set, else in-memory (warning) | Istio/Kubernetes/Kafka/pgvector adapters where configured; unconfigured steps report `skipped` | `INTERNAL_SERVICE_TOKEN` required |

## Process modes

| `AGENT_MODE` | Gateway | Orchestrator | Agents (1–5, domain) |
| :-- | :-- | :-- | :-- |
| `demo` (default) | Self-demo (benign intent, injection, forged proof) then exit; mock only | Runs the two demo scenarios on scripted stand-ins, then exits | Run the agent's demo scenario, then exit (the domain agent scaffolds every domain into `GENERATED_DIR`) |
| `serve` | Keeps serving; forwards intents and approvals to `ORCHESTRATOR_URL` | Serves the workflow API; executes activities on `AGENT_ENDPOINTS` (scripted stand-ins in mock mode when none are configured) | Serve the agent's activities at `POST /v1/activities/:name` on `AGENT_PORT` |

Live mode always serves (the gateway and the orchestrator ignore `demo` in live mode). Container images
set `AGENT_MODE=serve`.

## Variables

| Variable | Default | Description |
| :-- | :-- | :-- |
| `REDBANK_MODE` | `mock` | `mock` or `live` (see above). |
| `REDBANK_AGENT_ID` | app-specific | Identity used for cost attribution, log context and cache namespaces. Each app passes its own default (`agent1-ingestion`, `agent-gateway`, …). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. |
| `LOG_FORMAT` | `text` | `text` for humans, `json` for log shippers (one JSON object per line). Container images default to `json`. |
| `VLLM_BASE_URL` | `http://vllm.redbank.local:8000/v1` | OpenAI-compatible base URL. `/chat/completions` and `/embeddings` are appended. |
| `VLLM_API_KEY` | — | Sent as `Authorization: Bearer …` when set. |
| `VLLM_MODEL_LLM` | `meta-llama/Llama-3.3-70B-Instruct` | Model id for the `llm` tier (architectural reasoning). |
| `VLLM_MODEL_SLM` | `meta-llama/Llama-3.1-8B-Instruct` | Model id for the `slm` tier (extraction, classification). |
| `VLLM_MODEL_GUARD` | `meta-llama/Llama-Guard-3-8B` | Safety classifier for the `guard` tier (prompt firewall). |
| `VLLM_MODEL_EMBEDDING` | — | Embedding model for the semantic cache (live mode). |
| `VLLM_EMBEDDING_DIMENSIONS` | `1024` | Width of the embedding vectors; must match the pgvector column (`data/migrations/001_semantic_cache.sql`). |
| `VLLM_STRUCTURED_OUTPUT` | `json_object` | What the server is asked to enforce: `none`, `json_object` or `json_schema` (schema-guided decoding; requires a server that supports it). Zod validation happens regardless. |
| `VLLM_TIMEOUT_MS` | `60000` | Per-request timeout for inference and embedding calls. |
| `LLM_MAX_RETRIES` | `3` | Maximum attempts per `askJson()` call (self-healing loop and transport retries share the budget). |
| `PRICE_PER_1K_LLM` / `PRICE_PER_1K_SLM` / `PRICE_PER_1K_GUARD` | `0.40` / `0.05` / `0.05` | USD per 1K tokens per tier, used by `CostLedger` for attribution. Amortised GPU cost, not a vendor price. |
| `SEMANTIC_CACHE_THRESHOLD` | `0.95` | Cosine similarity at or above which two prompts (same namespace) count as the same intent. |
| `SEMANTIC_CACHE_TTL_MS` | `604800000` (7 days) | Cache entries older than this are ignored and evicted. |
| `DATABASE_URL` | — | Marks the pgvector store as desired in live mode. The connection itself is created by the application and passed to `createRuntime({ sqlExecutor })`; no driver is bundled. |
| `SLACK_WEBHOOK_URL` | — | Incoming webhook used to post approval requests (live mode). |
| `SLACK_SIGNING_SECRET` | — | Verifies `X-Slack-Signature` on the gateway's approval callback. Required for Slack approvals to be accepted. |
| `HITL_AUTO_APPROVE_DELAY_MS` | `3000` | Mock mode only: simulated human latency. |
| `HITL_DECISION_TIMEOUT_MS` | `86400000` (24 h) | Live mode: how long an agent waits for a decision before `ApprovalTimeoutError`. Maximum 2147483647 (≈ 24.8 days). |
| `GATEWAY_PORT` | `8080` | Listening port of `agent-gateway` (`0` = ephemeral, for tests). |
| `GATEWAY_PUBLIC_URL` | `http://localhost:${GATEWAY_PORT}` | External URL that DPoP proofs must be bound to (`htu`). Must match what clients see, including scheme and host. |
| `GATEWAY_REQUIRE_DPOP` | `true` | Mock mode only: when `false`, intents without a `DPoP` header are accepted as `anonymous`. Live mode always requires DPoP; approvals always require Slack signature or DPoP regardless of this flag. |
| `GATEWAY_ALLOWED_JKTS` | — | Comma-separated RFC 7638 thumbprints of authorised client keys. When set, intents from other keys get `403 KEY_NOT_AUTHORIZED`. In live mode manual approvals are refused unless the key is listed (DPoP proves possession of *a* key, not an identity). |
| `GATEWAY_KEEP_ALIVE` | — | Legacy alias of `AGENT_MODE=serve` for the gateway. |
| `WORKFLOW_STATE_DIR` | `.state/workflows` | Directory of the file-backed workflow store (`temporal-orchestrator`). |
| `GENERATED_DIR` | — (orchestrator/domain agent) | Where generated microservice scaffolds are written (`<dir>/<serviceName>/`). The orchestrator writes them when `gitops.publishScaffold` runs; the domain agent's demo writes to `.generated` by default. Unset in serve mode on read-only filesystems. |

### Service wiring (serve mode)

| Variable | Default | Description |
| :-- | :-- | :-- |
| `AGENT_MODE` | `demo` | `demo` or `serve` (see above). |
| `AGENT_PORT` | `8081` | Port of an agent's activity server. |
| `ORCHESTRATOR_PORT` | `8082` | Port of the orchestrator API. |
| `ORCHESTRATOR_URL` | — | Base URL of the orchestrator API, used by the gateway. **Required in live mode**: a gateway must not accept intents it cannot execute. |
| `AGENT_ENDPOINTS` | — | Comma-separated `<namespace>=<baseUrl>` pairs mapping activity namespaces to workers, e.g. `agent4=http://agent4-governor:8081,cards=http://domain-cards:8081`. Namespaces without an endpoint show in the orchestrator's `/healthz` as `missingActivities`. |
| `INTERNAL_SERVICE_TOKEN` | dev token (mock only) | Shared bearer token for every internal call (`Authorization: Bearer …` + `X-RedBank-Service`). At least 16 characters. **Required in live mode.** Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. |
| `ACTIVITY_TIMEOUT_MS` | `120000` | Timeout of one remote activity call (an activity may run several inference calls). |
| `REDBANK_DOMAIN` | — (domain agent) | Domain served by a domain-agent process: `accounts`, `cards`, `payments`, `lending`, `customer`, `ledger` or `open-finance`. Required in serve mode; the demo runs every domain when unset. |

### Integrations (live mode)

Each block is validated as a whole: a partially configured integration fails fast at start-up.

| Variable | Description |
| :-- | :-- |
| `JAMA_BASE_URL`, `JAMA_API_TOKEN`, `JAMA_PROJECT_ID`, `JAMA_ITEM_TYPE_ID`, `JAMA_EXTERNAL_ID_FIELD` | Jama Connect REST (`/rest/v1/items`) for Agent 1's requirement items. Token: personal access token (Bearer) or `user:password` (Basic). |
| `JIRA_BASE_URL`, `JIRA_API_TOKEN` | Jira REST (`/rest/api/3/issue`) for Agent 5's refactoring epics. Token: `email:apiToken` (Cloud) or a personal access token (Data Center). |
| `KUBERNETES_API_URL`, `KUBERNETES_TOKEN` or `KUBERNETES_TOKEN_FILE`, `ISTIO_POLICY_NAMESPACE` | Kill switch: scale-to-zero (`deployments/scale`) and Istio DENY `AuthorizationPolicy` (default namespace `istio-system`). In-cluster: `https://kubernetes.default.svc` and the service-account token file. Trust the API server CA with `NODE_EXTRA_CA_CERTS`. |
| `KAFKA_REST_URL`, `KAFKA_CLUSTER_ID`, `KAFKA_REST_TOKEN` | Kafka REST proxy: the event bus (`KAFKA_REST_URL`) and, with `KAFKA_CLUSTER_ID`, the kill switch's ACL/consumer-group severing (v3 admin API). |
| `DATABASE_URL` + `SqlExecutor` | pgvector cache store and the kill switch's memory freeze (`memory_freezes`). |

## Programmatic overrides

`createRuntime(config, options)` accepts fully-built adapters for advanced composition and tests:
`provider`, `embeddings`, `cacheStore`, `approvalGateway`, `notifier`, `events`, `logger`, plus `mockRules`
(fixtures for the scripted provider), `redactor` (applied to every log line), `fetchImpl` (reused by every
adapter built on the runtime), `sqlExecutor`, `approvalRegistry` (share one registry between the HITL gateway
and the HTTP callback) and `hitlPolicy` (`humanRequiredFrom`, default `HIGH`; `requireVerifiedEvidence`,
default `true` in live mode — an approval whose evidence is not cryptographically verified is converted into a
denial). The runtime exposes `serviceToken`, `notifier`, `sql` and `fetchImpl` for adapters built on top of it.

`bootstrapAgent(options, main)` runs `main` in demo mode; with `activities: (runtime) => handlers` and
`AGENT_MODE=serve` it serves those activities instead (`onListening`, `shutdownSignal` and `describe` are
available for embedding and tests).

`createSecurityRuntime(runtime, options)` accepts `useLlmGuard` (default: live mode only), `replayCache`
and `killSwitchAdapters` (default: the integrations configured on the runtime).

## Example: live mode with Slack approvals and pgvector

```bash
export REDBANK_MODE=live
export AGENT_MODE=serve
export INTERNAL_SERVICE_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
export VLLM_BASE_URL=https://inference.gpu.redbank.local/v1
export VLLM_MODEL_EMBEDDING=BAAI/bge-large-en-v1.5   # 1024 dimensions
export DATABASE_URL=postgres://redbank:***@rds.redbank.local:5432/redbank
export SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/XXXX
export SLACK_SIGNING_SECRET=***
export GATEWAY_PUBLIC_URL=https://gateway.redbank.local
export ORCHESTRATOR_URL=http://temporal-orchestrator.orchestration.svc.cluster.local:8082
export AGENT_ENDPOINTS="agent1=http://agent1-ingestion.agents.svc.cluster.local:8081,agent2=…,cards=http://domain-cards.agents.svc.cluster.local:8081,…"
export KAFKA_REST_URL=http://kafka-rest.data.svc.cluster.local:8082
export LOG_FORMAT=json
```

The application that owns the database pool passes it in:

```ts
import { Pool } from 'pg';
import { createRuntime, loadConfig } from '@redbank/shared-core';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const runtime = createRuntime(loadConfig(process.env, { defaultAgentId: 'agent3-scoper' }), {
    sqlExecutor: (sql, params) => pool.query(sql, params)
});
```
