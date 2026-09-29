# Configuration reference

All configuration is read from environment variables by `loadConfig()` in `@redbank/shared-core`
(`packages/shared-core/src/config.ts`) and validated with Zod. Invalid or out-of-range values fail fast with a
message that lists every offending variable. Empty strings count as unset. `.env.example` in the repository
root mirrors this table.

## Modes

| `REDBANK_MODE` | Inference | Embeddings | Knowledge stores (cache, glossary, vocabulary index, corpus) | Approvals | Events | Containment | Source control | Service token |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `mock` (default) | Scripted fixtures shipped with each agent (every tier, including `cloud` when enabled) | Lexical hashing | In-memory | Auto-approve after `HITL_AUTO_APPROVE_DELAY_MS` (decisions marked *unverified*); workflows notify through the log | In-memory bus | Simulated adapters (report success, record actions) | Simulated provider (pull request recorded, copy in `GENERATED_DIR`) | Development token unless `INTERNAL_SERVICE_TOKEN` is set |
| `live` | OpenAI-compatible endpoint (`VLLM_BASE_URL`, engine profile `INFERENCE_ENGINE`); optional `cloud` escalation tier behind a redactor | `VLLM_MODEL_EMBEDDING` if set, else hashing (warning) | PostgreSQL + pgvector when `DATABASE_URL` is set (the pool is opened at start-up; needs the optional `pg` driver), else in-memory (warning) | Slack if `SLACK_WEBHOOK_URL` is set, else wait for a DPoP-authenticated callback from an allow-listed key, then time out — never auto-approve; unverified approvals are converted into denials | `KafkaRestEventBus` if `KAFKA_REST_URL` is set, else in-memory (warning) | Istio/Kubernetes/Kafka/pgvector adapters where configured; unconfigured steps report `skipped` | GitHub pull requests when `GIT_PROVIDER=github`, else simulated | `INTERNAL_SERVICE_TOKEN` required |

## Process modes

| `AGENT_MODE` | Gateway | Orchestrator | Agents (1–5, domain) |
| :-- | :-- | :-- | :-- |
| `demo` (default) | Self-demo (benign intent, a diagram attachment, injections in the payload and in an attachment, forged proof) then exit; mock only | Runs the two demo scenarios on scripted stand-ins, then exits | Run the agent's demo scenario, then exit (the domain agent scaffolds every domain into `GENERATED_DIR`) |
| `serve` | Keeps serving; forwards intents and approvals to `ORCHESTRATOR_URL`; `GET /openapi.json` describes the API | Serves the workflow API; executes activities on `AGENT_ENDPOINTS` (scripted stand-ins in mock mode when none are configured) | Serve the agent's activities at `POST /v1/activities/:name` on `AGENT_PORT`; Agent 1 also receives Jira webhooks at `POST /v1/webhooks/jira`, Agent 5 consumes the CDC topic in the background |

Live mode always serves (the gateway and the orchestrator ignore `demo` in live mode). Container images
set `AGENT_MODE=serve`.

## Variables

### Core and inference

| Variable | Default | Description |
| :-- | :-- | :-- |
| `REDBANK_MODE` | `mock` | `mock` or `live` (see above). |
| `REDBANK_AGENT_ID` | app-specific | Identity used for cost attribution, log context and cache namespaces. Each app passes its own default (`agent1-ingestion`, `agent-gateway`, …). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. |
| `LOG_FORMAT` | `text` | `text` for humans, `json` for log shippers (one JSON object per line). Container images default to `json`. |
| `INFERENCE_ENGINE` | `vllm` | Engine profile behind `VLLM_BASE_URL`: `vllm` (strict `json_schema`, request priorities), `sglang` (`json_schema` without `strict`, no priorities — RadixAttention orders by shared prefix) or `generic`. See ADR 0012. |
| `VLLM_BASE_URL` | `http://vllm.redbank.local:8000/v1` | OpenAI-compatible base URL. `/chat/completions` and `/embeddings` are appended. |
| `VLLM_API_KEY` | — | Sent as `Authorization: Bearer …` when set. |
| `VLLM_MODEL_LLM` | `meta-llama/Llama-3.3-70B-Instruct` | Model id for the `llm` tier (architectural reasoning). |
| `VLLM_MODEL_SLM` | `meta-llama/Llama-3.1-8B-Instruct` | Model id for the `slm` tier (extraction, classification). |
| `VLLM_MODEL_GUARD` | `meta-llama/Llama-Guard-3-8B` | Safety classifier for the `guard` tier (prompt firewall). |
| `VLLM_MODEL_VISION` | `meta-llama/Llama-3.2-11B-Vision-Instruct` | Multimodal model for the `vision` tier (architecture diagrams and screenshots attached to intents; Agent 2 reads them before extraction). |
| `VLLM_MODEL_EMBEDDING` | — | Embedding model for the semantic cache, the regulatory corpus and the vocabulary index (live mode). |
| `VLLM_EMBEDDING_DIMENSIONS` | `1024` | Width of the embedding vectors; must match the pgvector columns (`data/migrations/001`, `002`, `005`). |
| `VLLM_STRUCTURED_OUTPUT` | `json_object` | What the server is asked to enforce: `none`, `json_object` or `json_schema` (schema-guided decoding; requires a server that supports it). Zod validation happens regardless. |
| `VLLM_TIMEOUT_MS` | `60000` | Per-request timeout for inference and embedding calls. |
| `LLM_MAX_RETRIES` | `3` | Maximum attempts per `askJson()` call on the primary tier (self-healing loop and transport retries share the budget). |
| `LLM_CIRCUIT_BREAKER_FAILURES` / `LLM_CIRCUIT_BREAKER_RESET_MS` | `5` / `30000` | Consecutive transport failures that open the inference circuit, and how long every call fails fast before one probe is let through. |
| `CLOUD_LLM_ALLOWED` | `false` | Enables the `cloud` escalation tier (ADR 0013): used **only** after the local tier has spent its retries without a grounded, valid answer, with PII-redacted text, never with images. Requires `CLOUD_LLM_BASE_URL` and `CLOUD_LLM_MODEL`; in live mode the runtime must have a redactor (every app passes `Sanitizer.maskPii`). |
| `CLOUD_LLM_BASE_URL` / `CLOUD_LLM_API_KEY` / `CLOUD_LLM_MODEL` | — | OpenAI-compatible endpoint, key and model of the escalation tier. |
| `PRICE_PER_1K_LLM` / `PRICE_PER_1K_SLM` / `PRICE_PER_1K_GUARD` / `PRICE_PER_1K_VISION` / `PRICE_PER_1K_CLOUD` | `0.40` / `0.05` / `0.05` / `0.10` / `3.00` | USD per 1K tokens per tier, used by `CostLedger` for attribution. Local tiers: amortised GPU cost; `cloud`: the vendor price. |
| `SEMANTIC_CACHE_THRESHOLD` | `0.95` | Cosine similarity at or above which two prompts (same namespace) count as the same intent. |
| `SEMANTIC_CACHE_TTL_MS` | `604800000` (7 days) | Cache entries older than this are ignored and evicted. |
| `DATABASE_URL` | — | Live mode: `bootstrapAgent()` opens a pool on it at start-up (optional `pg` driver, `npm install pg`) and every SQL-backed adapter uses it — semantic cache, glossary, vocabulary index, regulatory corpus, memory freezes. Apply `data/migrations` first (`npm run db:migrate`). Ignored in mock mode. |

### Humans in the loop

| Variable | Default | Description |
| :-- | :-- | :-- |
| `SLACK_WEBHOOK_URL` | — | Incoming webhook used to post approval requests (live mode). |
| `SLACK_SIGNING_SECRET` | — | Verifies `X-Slack-Signature` on the gateway's approval callback. Required for Slack approvals to be accepted. |
| `HITL_AUTO_APPROVE_DELAY_MS` | `3000` | Mock mode only: simulated human latency. |
| `HITL_DECISION_TIMEOUT_MS` | `86400000` (24 h) | Live mode: how long an agent waits for a decision before `ApprovalTimeoutError`. Maximum 2147483647 (≈ 24.8 days). |
| `HITL_HUMAN_REQUIRED_FROM` | `HIGH` | Risk level (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) from which a human decision is required; lower levels are approved by policy and recorded as such. Applies to the CAB gate and the workflows' approval steps. |

### Gateway

| Variable | Default | Description |
| :-- | :-- | :-- |
| `GATEWAY_PORT` | `8080` | Listening port of `agent-gateway` (`0` = ephemeral, for tests). |
| `GATEWAY_PUBLIC_URL` | `http://localhost:${GATEWAY_PORT}` | External URL that DPoP proofs must be bound to (`htu`). Must match what clients see, including scheme and host; also the `servers` entry of `/openapi.json`. |
| `GATEWAY_REQUIRE_DPOP` | `true` | Mock mode only: when `false`, intents without a `DPoP` header are accepted as `anonymous`. Live mode always requires DPoP; approvals always require Slack signature or DPoP regardless of this flag. |
| `GATEWAY_ALLOWED_JKTS` | — | Comma-separated RFC 7638 thumbprints of authorised client keys. When set, intents from other keys get `403 KEY_NOT_AUTHORIZED`. In live mode manual approvals are refused unless the key is listed (DPoP proves possession of *a* key, not an identity). |
| `GATEWAY_RATE_LIMIT_PER_MINUTE` / `GATEWAY_RATE_LIMIT_BURST` | `120` / same as per-minute | Token bucket per client on the `/v1` routes: the proof key thumbprint once authenticated, the Slack channel for signed interactions, the source address for callers that fail authentication. Over the limit: `429 RATE_LIMITED` with `Retry-After`. Per replica; the ingress enforces the global quota. |
| `GATEWAY_TRUST_PROXY` | `false` | Key anonymous and unauthenticated callers by the first `X-Forwarded-For` hop instead of the socket peer. Only behind an ingress that overwrites the header. |
| `GATEWAY_MAX_ATTACHMENTS` / `GATEWAY_MAX_ATTACHMENT_BYTES` | `4` / `1500000` | Multimodal inputs per intent and decoded bytes per attachment. Allowed types: `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `text/plain`, `text/markdown`, `application/json`. Text attachments and descriptions pass the prompt firewall; images go to vision-capable agents only. The body limit follows from these two values. |
| `GATEWAY_KEEP_ALIVE` | — | Legacy alias of `AGENT_MODE=serve` for the gateway. |

### Console

The console (`apps/console-ui`) is a backend-for-frontend: it holds the internal service token and serves the
HITL queue, the observation dashboard and the workflow explorer to browsers that never hold a credential.
It does not authenticate people; an identity-aware proxy at the ingress does, and forwards the identity.

| Variable | Default | Description |
| :-- | :-- | :-- |
| `CONSOLE_PORT` | `8083` | Listening port of `console-ui` in serve mode (`0` = ephemeral). |
| `CONSOLE_USER_HEADER` | `x-forwarded-user` | Header the ingress' OIDC proxy sets with the signed-in user (`x-forwarded-email` is read as the display e-mail when present). |
| `CONSOLE_TRUST_PROXY_AUTH` | `false` | When `true`, the header is the identity and decisions carry **verified** `console-sso` evidence. Only set it behind a proxy that overwrites the header and is the sole caller of the console (the mesh policy in `deploy/k8s` enforces this). When `false`, the header (or `dev.user`) is a label and decisions are *unverified*: a live orchestrator records them as denials, which is the safe failure; mock mode accepts them for rehearsal. |
| `GATEWAY_URL` | — | Base URL of the gateway, scraped for the observation view (`/healthz`, `/metrics`). The console also scrapes `ORCHESTRATOR_URL` (required to serve) and every `AGENT_ENDPOINTS` entry. |

### Orchestrator and generated code

| Variable | Default | Description |
| :-- | :-- | :-- |
| `WORKFLOW_STATE_DIR` | `.state/workflows` | Directory of the file-backed workflow store (`temporal-orchestrator`). |
| `GENERATED_DIR` | — (orchestrator/domain agent) | Where a copy of every published scaffold is written (`<dir>/<serviceName>/`), whatever the Git provider. The domain agent's demo writes to `.generated` by default. Unset in serve mode on read-only filesystems. |
| `GIT_PROVIDER` | `simulated` | `simulated` (pull request recorded, never sent) or `github` (live mode only; mock mode stays simulated with a warning). |
| `GIT_API_URL` | `https://api.github.com` | GitHub API root; for GitHub Enterprise Server `https://<host>/api/v3`. |
| `GIT_TOKEN` | — | Fine-grained token with `contents: write` and `pull_requests: write` on `GIT_REPOSITORY`. Required with `GIT_PROVIDER=github`. |
| `GIT_REPOSITORY` | — | `owner/name` the scaffolds are published to. Required with `GIT_PROVIDER=github`; the simulated provider defaults to `redbank/<service>`. |
| `GIT_BASE_BRANCH` | `main` | Branch the scaffold branches (`scaffold/<service>/<fingerprint>`) are cut from and pull requests target. |
| `GIT_SCAFFOLD_PATH` | `services` | Directory prefix inside the repository (`<prefix>/<service>/…`). Empty = repository root. |

### Service wiring (serve mode)

| Variable | Default | Description |
| :-- | :-- | :-- |
| `AGENT_MODE` | `demo` | `demo` or `serve` (see above). |
| `AGENT_PORT` | `8081` | Port of an agent's activity server. |
| `ORCHESTRATOR_PORT` | `8082` | Port of the orchestrator API. |
| `ORCHESTRATOR_URL` | — | Base URL of the orchestrator API, used by the gateway and the console. **Required in live mode**: a gateway must not accept intents it cannot execute, and the console's queue is the orchestrator's. |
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
| `JIRA_WEBHOOK_SECRET` | Verifies `X-Hub-Signature` (HMAC-SHA256) on Agent 1's Jira webhook ingress (`POST /v1/webhooks/jira` in serve mode). Required in live mode for the route to accept anything (503 until set); mock mode accepts unsigned payloads. |
| `KUBERNETES_API_URL`, `KUBERNETES_TOKEN` or `KUBERNETES_TOKEN_FILE`, `ISTIO_POLICY_NAMESPACE` | Kill switch: scale-to-zero (`deployments/scale`) and Istio DENY `AuthorizationPolicy` (default namespace `istio-system`). In-cluster: `https://kubernetes.default.svc` and the service-account token file. Trust the API server CA with `NODE_EXTRA_CA_CERTS`. |
| `KAFKA_REST_URL`, `KAFKA_CLUSTER_ID`, `KAFKA_REST_TOKEN` | Kafka REST proxy: the event bus (`KAFKA_REST_URL`) and, with `KAFKA_CLUSTER_ID`, the kill switch's ACL/consumer-group severing (v3 admin API). |
| `DATABASE_URL` | Opened by `bootstrapAgent()` (optional `pg` driver): semantic cache, glossary, vocabulary index, regulatory corpus and the kill switch's memory freeze (`memory_freezes`). Schema: `data/migrations`, applied with `npm run db:migrate`. |
| `GIT_PROVIDER=github`, `GIT_API_URL`, `GIT_TOKEN`, `GIT_REPOSITORY`, `GIT_BASE_BRANCH`, `GIT_SCAFFOLD_PATH` | Pull requests with generated scaffolds (Git Data + Pulls API). Validated as a block: `github` needs the token and the repository. |
| `CLOUD_LLM_ALLOWED`, `CLOUD_LLM_BASE_URL`, `CLOUD_LLM_API_KEY`, `CLOUD_LLM_MODEL` | The escalation tier of ADR 0013; validated as a block. |

## Programmatic overrides

`createRuntime(config, options)` accepts fully-built adapters for advanced composition and tests:
`provider`, `embeddings`, `cacheStore`, `approvalGateway`, `notifier`, `events`, `language`,
`vocabularyIndex`, `regulatory`, `logger`, plus `mockRules` (fixtures for the scripted provider), `redactor`
(applied to every log line and to every text that leaves for the cloud tier), `fetchImpl` (reused by every
adapter built on the runtime), `sqlExecutor`, `approvalRegistry` (share one registry between the HITL gateway
and the HTTP callback) and `hitlPolicy` (`humanRequiredFrom`, default `HIGH`; `requireVerifiedEvidence`,
default `true` in live mode — an approval whose evidence is not cryptographically verified is converted into a
denial). The runtime exposes `serviceToken`, `notifier`, `sql`, `fetchImpl`, `language`, `vocabulary` (the
`VocabularyMatcher`) and `regulatory` for adapters built on top of it.

`askJson()` options that shape a call: `tier`, `prefill` (stable domain prefix), `context` (request-specific
knowledge, placed last), `attachments` (images, `vision` tier), `grounding` (checks + `onFailure`),
`priority`, `cache` (`true | 'exact' | false`), `escalateTo` (`false` to keep a call on the local tiers) and
`escalationAttempts`.

`bootstrapAgent(options, main)` runs `main` in demo mode; with `activities: (runtime) => handlers` and
`AGENT_MODE=serve` it serves those activities instead (`onListening`, `shutdownSignal`, `describe`, `routes`
for extra HTTP routes such as webhooks, `background` for consumers, and `sqlFactory` for tests are available
for embedding). In live mode with `DATABASE_URL` it opens the pool before `main` and closes it afterwards.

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

The pool is opened by `bootstrapAgent()`; an application that composes the runtime itself can still pass its
own executor:

```ts
import { createRuntime, createSqlExecutor, loadConfig } from '@redbank/shared-core';

const connection = await createSqlExecutor(process.env.DATABASE_URL!, { poolSize: 5 }); // loads the optional `pg` driver
const runtime = createRuntime(loadConfig(process.env, { defaultAgentId: 'agent3-scoper' }), { sqlExecutor: connection.sql });
```

## Example: local-first with a cloud escalation tier (ADR 0013)

```bash
export CLOUD_LLM_ALLOWED=true                       # a CAB-visible decision; off by default
export CLOUD_LLM_BASE_URL=https://api.example.com/v1
export CLOUD_LLM_MODEL=frontier-1
export CLOUD_LLM_API_KEY=***                        # from the secret store
export PRICE_PER_1K_CLOUD=3.0
```

With these set, `/healthz` of every runtime reports `escalation: cloud (frontier-1)`; a design that the local
`llm` tier could not ground in `LLM_MAX_RETRIES` attempts is sent once more — redacted, with its correction
history — to the cloud tier before it is reported to a human.
