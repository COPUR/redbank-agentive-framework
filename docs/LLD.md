# Low-Level Design (LLD)

**System:** RedBank Agentive-Architecture-Framework · **Version:** 2.2.0 · **Classification:** RESTRICTED / INTERNAL

This document describes the code as it is. Every section names the module it documents; when in doubt, the
tests next to each module (`*.test.ts`) are the executable specification. Target-state material that is not
yet implemented is confined to [HLD.md](HLD.md) and [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md).

## 1. Module map

```text
packages/shared-core/src
├── logger.ts                  ConsoleLogger (text|json), redactor hook, child context, silentLogger
├── errors.ts                  RedBankError hierarchy with stable codes (LLM_OUTPUT_INVALID, APPROVAL_DENIED, …)
├── config.ts                  loadConfig(): Zod-validated environment → RuntimeConfig; mockConfig()
├── ports/                     llm, embeddings, cache, approval (+ wire schemas), events (Topics catalogue), intents,
│                              activities (ActivityResult, ActivityExecutor, registry, local/composite executors), notifications
├── adapters/
│   ├── llm/                   scripted_llm (fixtures + failure scripts), openai_compatible (vLLM over fetch)
│   ├── embeddings/            hashing_embeddings (offline), openai_compatible_embeddings
│   ├── cache/                 in_memory_cache_store, pgvector_cache_store (SqlExecutor injection, freeze check)
│   ├── approval/              pending_approvals (registry), auto_approve, registry_gateway, slack (+ signatures)
│   ├── notifications/         log_notifier, slack_notifier (ask without waiting: durable workflows)
│   └── events/                in_memory_bus, kafka_rest_bus (Kafka REST proxy)
├── cognitive/
│   ├── cognitive_client.ts    askJson / askSlm / askLlm — the Deterministic Sandwich "meat"; cache: true | 'exact' | false
│   ├── semantic_cache.ts      namespace hashing, exact + similarity lookup (exactOnly), remember()
│   ├── cost_ledger.ts         per-call pricing, totals by agent/tier, cache savings, Prometheus counters
│   ├── hitl_manager.ts        risk policy + ApprovalGateway + decision events
│   └── prompting.ts           JSON-schema system prompt, error amendment, JSON extraction, Zod issue summaries
├── http/
│   ├── server.ts              JsonRouter, createJsonServer (bounded bodies, Zod bodies, error mapping, /metrics)
│   ├── client.ts              JsonHttpClient (retries, typed responses, RemoteCallError)
│   ├── service_auth.ts        ServiceAuth (constant-time bearer token), resolveServiceToken
│   ├── activity_server.ts     createActivityServer(): POST /v1/activities/:name for a worker
│   ├── activity_client.ts     HttpActivityInvoker (namespace → worker URL), parseAgentEndpoints
│   └── errors.ts              HttpError, PayloadTooLargeError, RemoteCallError
├── schema/                    json_schema.ts (Zod → JSON Schema subset), domain.ts (shared contracts), domains.ts (domain catalogue)
├── metrics.ts                 dependency-free Prometheus registry (counters, gauges, histograms)
├── util/file_map.ts           writeFileMap(): safe writer for generated file sets
├── runtime.ts                 createRuntime(): composition root per mode
├── bootstrap.ts               bootstrapAgent(): config → runtime → main | serve activities → audit event → FinOps summary
└── index.ts                   public API

packages/security-lib/src
├── sanitizer.ts               Sanitizer.redact/maskPii/maskObject, isValidLuhn, isValidIban
├── prompt_guard.ts            HeuristicPromptGuard, LlmPromptGuard, CompositePromptGuard
├── dpop.ts                    verifyDpopProof, createDpopProof, computeJwkThumbprint, InMemoryReplayCache
├── kill_switch.ts             KillSwitch + ports + simulated/unconfigured adapters + metrics
├── kill_switch_adapters.ts    KubernetesWorkloadController, IstioIdentityRevoker, KafkaRestAdminSeverer, PgVectorMemoryFreezer
└── index.ts                   createSecurityRuntime() (live adapters from the configured integrations)

apps/<agent>/src               schemas.ts · agent.ts · activities.ts · fixtures.ts · main.ts · index.ts · <business rules>.ts · *.test.ts
apps/domain-agent/src          schemas.ts (ServiceRequest/Design/Blueprint) · policy.ts · generator.ts · agent.ts · activities.ts · fixtures.ts · main.ts
apps/agent-gateway/src         server.ts (routes), ports.ts, orchestrator_client.ts, approval_sinks.ts, dispatcher.ts (in-memory), main.ts
apps/temporal-orchestrator/src workflow.ts (model), state_store.ts, runtime.ts, server.ts (API), main.ts,
                               workflows/{local_activities, provision_sovereign_ledger, develop_domain_microservice, develop_estate}.ts
tools/e2e/src                  fleet.test.ts — gateway + orchestrator + 12 workers over real sockets
```

Dependency direction: apps → security-lib → shared-core → (zod, node built-ins). No package depends on an
app; shared-core has no dependency on security-lib (the logger's redactor is injected to keep it that way).

## 2. Runtime composition

`createRuntime(config, options)` (`runtime.ts`) selects one adapter per port:

| Port | Mock mode | Live mode |
| :-- | :-- | :-- |
| `LlmProvider` | `ScriptedLlmProvider(mockRules)` | `OpenAiCompatibleLlmProvider` |
| `EmbeddingProvider` | `HashingEmbeddingProvider(256)` | `OpenAiCompatibleEmbeddingProvider` if `VLLM_MODEL_EMBEDDING`, else hashing |
| `SemanticCacheStore` | `InMemoryCacheStore` | `PgVectorCacheStore` if `DATABASE_URL` and `options.sqlExecutor`, else in-memory |
| `ApprovalGateway` | `AutoApproveGateway` | `SlackApprovalGateway` if `SLACK_WEBHOOK_URL`, else `RegistryApprovalGateway` |
| `ApprovalNotifier` | `LogApprovalNotifier` | `SlackApprovalNotifier` if `SLACK_WEBHOOK_URL`, else log |
| `EventBus` | `InMemoryEventBus` | `KafkaRestEventBus` if `KAFKA_REST_URL`, else in-memory (warning) |
| service token | development token (warning) | `INTERNAL_SERVICE_TOKEN` (required) |

The returned `Runtime` exposes `cognitive`, `cache`, `costs`, `hitl`, `approvals` (the pending registry),
`notifier`, `events`, `serviceToken`, `sql`, `fetchImpl`, `logger`, `describe()` and `close()`.
`createSecurityRuntime(runtime)` (security-lib) adds the prompt guard (heuristics; plus the classifier in
live mode), the kill switch (simulated adapters in mock mode; in live mode `IstioIdentityRevoker` and
`KubernetesWorkloadController` when `KUBERNETES_*` are set, `KafkaRestAdminSeverer` when `KAFKA_CLUSTER_ID`
is set, `PgVectorMemoryFreezer` when a `SqlExecutor` was injected, unconfigured placeholders otherwise) and
the DPoP replay cache. `bootstrapAgent()` wraps an agent's `main` with configuration loading, runtime
creation, the `agent.run.completed` audit event, the FinOps summary line and the process exit code; with
`activities` and `AGENT_MODE=serve` it serves the activities (`createActivityServer`) until SIGTERM instead.

## 3. The cognitive loop: `CognitiveClient.askJson()`

```ts
const result = await runtime.cognitive.askLlm(prompt, {
    schema: ComplianceVerdictSchema,        // z.ZodType — the contract
    schemaName: 'ComplianceVerdict',        // part of the cache namespace and the logs
    instructions: 'You are a payments compliance officer.',
    maxRetries: 3                           // default LLM_MAX_RETRIES
});
// result: { data, tier, model, attempts, cached, similarity?, costUsd, usage, rawText }
```

1. **Cache lookup** in namespace `${agentId}:${schemaName}:${tier}:${contractHash}` — the contract hash covers
   the JSON Schema and the instructions, so any change to either is a new intent space (skipped with
   `cache: false`). A hit is re-validated with `schema.safeParse`; a stale hit is evicted and the call proceeds
   as a miss *for the current prompt* (its own hash and embedding). A failing cache store logs a warning and
   counts as a miss; inference never depends on the cache being up.
2. **Conversation** = system prompt (task rules + the JSON Schema produced by `zodToJsonSchema(schema)`) +
   user prompt. `responseFormat` is `json_schema` when `VLLM_STRUCTURED_OUTPUT=json_schema`, otherwise
   `json_object`; the adapter degrades gracefully.
3. **Attempt loop** (`attempts < maxRetries`): `provider.complete()` → `CostLedger.record()` →
   `extractJsonCandidate()` (strips fences / prose around the object) → `JSON.parse` → `schema.safeParse`.
   * Parse or validation failure → `amendMessagesWithError()` appends the rejected output as an assistant turn
     and the issues (`summariseZodError`, with literal-union and enum alternatives spelled out) as a user turn;
     the loop continues.
   * Retryable `LlmTransportError` → exponential backoff (100 ms · 2ⁿ, capped at 2 s) and retry; non-retryable
     → rethrown.
4. **Success** → `SemanticCache.remember()` (reusing the hash/embedding computed at lookup) → result.
5. **Exhaustion** → `LlmOutputInvalidError { attempts, lastRawOutput, issues }`.

Sequence: ![Recovery loop](seq_recovery.svg)

### 3.1 Providers

* `ScriptedLlmProvider(rules, { fallback?, latencyMs? })` matches a rule (`tier`, `when`: substring, RegExp or
  predicate) against the **first** user message, so a rule stays matched across self-healing retries. A rule's
  `failFirst: { attempts, mode }` produces `malformed_json`, a `schema_violation` payload or a `transport_error`
  for the first N attempts, which is how the demos exercise the real recovery loop. Every request is recorded
  in `calls`, and the tests assert on the amended prompts.
* `OpenAiCompatibleLlmProvider` posts `{ model, messages, temperature, max_tokens?, response_format? }` to
  `${baseUrl}/chat/completions` with `AbortSignal.timeout`, maps non-2xx to `LlmTransportError` (retryable for
  5xx/429), reads `choices[0].message.content` and `usage` (falling back to estimates, flagged `estimated`).

### 3.2 Zod → JSON Schema

`schema/json_schema.ts` converts objects (required/optional, `additionalProperties: false`), strings with
length/regex/format checks, numbers (`integer`, bounds), booleans, enums, literal unions (`enum` + type),
arrays (item bounds), records, unions, nullable/optional/default/effects/branded wrappers and tuples. Unknown
constructs degrade to `{}`; Zod remains the validator of record.

## 4. Contracts

Shared (`schema/domain.ts`): `RiskLevelSchema`, `OrdinalScoreSchema` (1|2|3), `TechRadarRingSchema`,
`AccountSchema`, `CardAuthorizationSchema` (card *token*, never PAN), `AgentRunSummarySchema`.

Per agent (`apps/<agent>/src/schemas.ts`):

| Agent | Input contract | Model output contract |
| :-- | :-- | :-- |
| 1 | `JiraWebhookSchema` (ticket key regex, summary, description) | `DomainInferenceSchema`: inferredDomain, bianServiceDomain, confidence ∈ [0,1], pciDssRequirements[], rationale? |
| 2 | `TopographyInput` (estate, CMDB export text) | `TopologyExtractionSchema` (SLM): databases[{name, engine, owningSystem, holdsCardholderData}], services[] · `TopologySplitSchema` (LLM): boundedContexts[{name, databases, isCde, migrationPattern}], estimatedMonthlyCostUsd |
| 3 | `LldSubmissionSchema` (lldId, service, content, facts{databaseQuery?, hasFapi2?, hasMtls?}, origin{agentId, workload, spiffeId}?) | `ComplianceVerdictSchema`: isValid, flaggedViolations[ViolationCode], severity, originAgentId?, rationale? |
| 4 | `GovernanceRequestSchema` (initiative, requirements, buySaaS scores, saasVendor?) | `BuildAssessmentSchema`: customBuild{sovereignty, apiCustomization, sla, tco ∈ 1..3}, estimatedBuildCostUsd, rationale |
| 5 | `CmdbCdcEventSchema` (component, changeType, attributes, description) | `TechRadarAssessmentSchema`: techRadar, complexityScore 0..100, isMonolith, hasDirectDbCoupling, bypassedCiCd, rationale? |

## 5. Semantic cache

* **Namespace** `agent:schema:tier:contractHash` — a response is never reused across contracts, tiers or
  instruction wordings. Entries older than `SEMANTIC_CACHE_TTL_MS` are evicted on lookup.
* **Exact path** `SHA-256(namespace ‖ NUL ‖ normalise(prompt))`, where `normalise` collapses whitespace.
* **Similarity path** `store.findSimilar(namespace, embedding, threshold, 1)`; cosine similarity ≥
  `SEMANTIC_CACHE_THRESHOLD` (0.95). The in-memory store scans the namespace; the pgvector store runs
  `ORDER BY embedding <=> $2::vector` with `1 - distance >= threshold`, served by an HNSW index.
* **Entries** carry the validated response, the model, the cost of the original inference (so hits report
  savings) and the embedding. Upsert on `(namespace, prompt_hash)`.
* **Embeddings** — `HashingEmbeddingProvider` (FNV-1a feature hashing of word uni/bigrams into 256 signed
  buckets, L2-normalised; lexical, deterministic, offline) or the `/v1/embeddings` adapter
  (`VLLM_EMBEDDING_DIMENSIONS`, default 1024 = pgvector column width).
* **Exact-only contracts** — `askJson(…, { cache: 'exact' })` skips the similarity path: `lookup(namespace,
  prompt, { exactOnly: true })` answers only for the identical normalised prompt and computes no embedding.
  Compliance verdicts (Agent 3) and service designs (domain agents) use it: two inputs that differ in one fact
  are different decisions, whatever their cosine similarity ([ADR 0010](adr/0010-exact-only-cache-for-control-decisions.md)).
* **Frozen agents** — `PgVectorCacheStore.put()` consults `memory_freezes` (migration 003) and refuses writes
  for an agent the kill switch froze; reads stay available for audit.

## 6. FinOps ledger

`CostLedger.record({ agentId, tier, model, purpose, usage })` prices `usage.totalTokens / 1000 ×
PRICE_PER_1K_<tier>` and logs `[FinOps] Token Cost (LLM): +$0.2296 USD (574 tokens, estimated). Session:
$0.4084`. `recordCacheHit()` accumulates avoided spend. `totals()` returns calls, USD by agent and tier, token
counts, cache hits and savings; `bootstrapAgent` prints them per run and puts `costUsd` into the audit event.

## 7. Human-in-the-loop

* `HitlManager.requestHumanApproval(context, riskLevel, metadata?)`: below the policy threshold
  (`humanRequiredFrom`, default HIGH) it returns a `policy` decision (`verified: false` — it is not a human
  channel); otherwise it builds an `ApprovalRequest` (UUID, agent, sanitised context, risk, metadata) and
  awaits `gateway.request()`. With `requireVerifiedEvidence` (set by `createRuntime()` in live mode) an
  *approval* whose evidence is unverified is converted into a denial. Every decision is published to
  `Topics.HITL_DECISIONS`.
* `ApprovalDecision.evidence = { type: 'mock' | 'policy' | 'slack-signature' | 'manual-callback', verified }`.
  Only decisions that arrived through a verified channel are `verified: true`; Agent 4 logs which it received.
* `PendingApprovalRegistry.wait(request, timeoutMs)` / `resolve(decision)`: the in-process bridge between an
  agent waiting for a decision and whoever receives it (the gateway callback, a test). It deliberately keeps
  the event loop alive; timeouts raise `ApprovalTimeoutError`.
* `SlackApprovalGateway` posts a Block Kit message (Approve/Deny buttons whose `value` is the request id) and
  waits on the registry. `verifySlackSignature()` recomputes `v0=HMAC-SHA256(secret, "v0:ts:body")` with a
  timing-safe compare and a ±300 s window; `parseSlackInteraction()` extracts action, request id, user and an
  optional comment.

Sequence: ![HITL](seq_hitl.svg)

## 8. Security library

### 8.1 Sanitiser

Order of operations: Emirates ID (`784-YYYY-NNNNNNN-C`) → IBAN candidates validated with mod-97 → PAN
candidates (13–19 digits with optional separators) masked when Luhn-valid **or** written as 4-4-4-4 → e-mail.
Output placeholders (`[REDACTED_PAN]`, `[REDACTED_IBAN]`, `[REDACTED_EID]`, `[REDACTED_EMAIL]`) are
idempotent. `redact()` returns findings per type; `maskObject()` walks JSON values. Long non-PII numbers
(timestamps, order ids) are left alone unless they pass the checksum.

### 8.2 Prompt guard

`HeuristicPromptGuard` rules (category, confidence): instruction override (0.95), system-prompt exfiltration
(0.9), bulk data extraction (0.8), role-play jailbreak (0.85), active HTML/JavaScript (0.95), large base64
blobs (0.6, can be disabled). `LlmPromptGuard` sends a Llama-Guard-style policy prompt on the `guard` tier,
accepts `safe` / `unsafe <codes>` and fails closed otherwise, mapping S13 → PROMPT_INJECTION and S7 →
DATA_EXFILTRATION. `CompositePromptGuard` runs guards in order and returns the first unsafe verdict.

### 8.3 DPoP (RFC 9449)

`verifyDpopProof({ proof, htm, htu, accessToken?, expectedNonce?, replayCache?, maxAgeSeconds = 300 })`:

1. compact JWS with three parts; header `typ = dpop+jwt`, `alg` in the allow-list
   (ES256, ES384, RS256, PS256, EdDSA), `jwk` present and public-only;
2. claims: `jti`, `iat`, `htm` equal to the request method, `htu` equal to the request URL without query and
   fragment, `|now − iat| ≤ maxAge`, `ath = base64url(SHA-256(access token))` when a token is presented,
   `nonce` when the server issued one;
3. key type matches the algorithm (P-256 for ES256, P-384 for ES384, RSA ≥ 2048, Ed25519 for EdDSA);
4. signature verified with `crypto.verify` (`ieee-p1363` for ECDSA, PSS padding for PS256);
5. `jti` recorded in the replay cache until one second past the acceptance window (rejected if already seen);
   the in-memory cache sweeps expired ids at most once per second.

Returns `{ jkt (RFC 7638 thumbprint), jti, iat, alg, publicKeyJwk }`. `createDpopProof()` is the matching
signer used by the gateway self-demo and tests.

### 8.4 Kill switch

`KillSwitch.execute(target{agentId, workload, namespace?, spiffeId}, reason, triggeredBy)` runs
`revoke-identity` → `scale-to-zero` → `sever-events` → `freeze-memory`, each through its port, each recorded
with status `ok | failed | skipped`, detail and duration. Failures do not stop later steps. `neutralised` is
true only when the first two steps succeeded. The report is published to `Topics.COMPLIANCE_INCIDENTS`.
`createSimulatedKillSwitchAdapters()` records actions (mock mode); `createUnconfiguredKillSwitchAdapters()`
reports every step as `skipped` for integrations that are not configured.

Live adapters (`kill_switch_adapters.ts`, each over an injected `fetch` against the platform's own API):

| Step | Adapter | Call | Evidence in the report |
| :-- | :-- | :-- | :-- |
| `revoke-identity` | `IstioIdentityRevoker` | `POST` (or `PUT` on 409) `security.istio.io/v1` `AuthorizationPolicy` `action: DENY` for the SPIFFE principal in `ISTIO_POLICY_NAMESPACE` | policy name and principal |
| `scale-to-zero` | `KubernetesWorkloadController` | `PATCH …/deployments/<workload>/scale` (`application/merge-patch+json`, `replicas: 0`), verifies the reported count | namespace and replica count |
| `sever-events` | `KafkaRestAdminSeverer` | `DELETE /v3/clusters/<id>/acls?principal=User:<agent>`, then delete the agent's consumer groups | ACLs revoked, groups deleted |
| `freeze-memory` | `PgVectorMemoryFreezer` | `INSERT … memory_freezes`, counts preserved rows | rows preserved |

Agent 3's pod needs `deployments/scale` in the agents namespace and `authorizationpolicies` in
`istio-system` (`deploy/k8s/base/agent3-rbac.yaml`), nothing more.

Sequence: ![Kill switch](seq_killswitch.svg)

## 9. Service-to-service transport (`packages/shared-core/src/http`, `ports/activities.ts`)

Every internal HTTP surface is built on one toolkit: `JsonRouter` (`:param` patterns, 405 with `allowed`),
`createJsonServer` (request id per call, bounded bodies → 413, `readJson(schema)` → 400 `VALIDATION_FAILED`,
`HttpError` → its status, anything else → 500 without detail, `GET /metrics`, request counters and latency
histograms) and `JsonHttpClient` (JSON in/out, `RemoteCallError` with the remote `error`/`detail`, retries with
backoff on 5xx/429/transport, Zod-validated responses, static headers for external APIs).

**Service authentication.** `ServiceAuth` compares a bearer token in constant time and reads the caller's
self-declared name from `X-RedBank-Service`. `resolveServiceToken` returns `INTERNAL_SERVICE_TOKEN`, or in
mock mode the development token with a warning; live mode without a token is a configuration error. Inside
the mesh, Istio STRICT mTLS and the `AuthorizationPolicy` allow-lists (`deploy/k8s/base/mesh.yaml`) add
workload identity; the token remains a defence in depth ([ADR 0008](adr/0008-interim-http-transport-and-service-auth.md)).

**Activity contract.** `Activity(ctx { workflowId, step, input, outputs }) → output | { kind: 'completed' |
'suspended' | 'halted' }` with `suspended.awaiting` either `{ type: 'approval', requestId, context, riskLevel }`
or `{ type: 'children', workflowIds, context }`. Names are namespaced `<worker>.<operation>`
(`ActivityRegistry('agent4').add('assess', …)`). `ActivityExecutor` (`has`, `execute`, `describe`) has three
implementations: `LocalActivityExecutor` (in-process handlers), `HttpActivityInvoker` (namespace → worker base
URL from `AGENT_ENDPOINTS`; `POST /v1/activities/<name>` with the call envelope; remote `ACTIVITY_INPUT_INVALID`
(422) is final, `ACTIVITY_FAILED` (500) and transport errors are retried because activities are idempotent by
contract) and `CompositeActivityExecutor` (first executor that serves the name). `createActivityServer`
exposes a worker's handlers: `GET /healthz` lists them, `POST /v1/activities/:name` requires the service token.

## 10. Agent gateway API (`apps/agent-gateway/src/server.ts`)

| Route | Auth | Behaviour | Responses |
| :-- | :-- | :-- | :-- |
| `GET /healthz` · `GET /metrics` | none | Liveness and adapter summary; Prometheus exposition | 200 |
| `POST /v1/intents` `{ intent, payload, subject? }` | `DPoP` header (always in live mode; mock mode may relax it with `GATEWAY_REQUIRE_DPOP=false`) | Verify proof (`htu = GATEWAY_PUBLIC_URL/v1/intents`) → key allow-list (`GATEWAY_ALLOWED_JKTS`, when set) → validate envelope → `promptGuard.inspect(payloadText)` → `dispatcher.dispatch()`; the `OrchestratorClient` starts the workflow named by `intent` with id `wf-<intentId>` and `payload` as input | 202 `{ intentId, workflowId, guard }` · 400 `INVALID_INTENT` / `MALFORMED_JSON` · 401 `DPOP_REQUIRED` / `DPOP_INVALID` · 403 `KEY_NOT_AUTHORIZED` / `PAYLOAD_REJECTED { category }` · 409 `NOT_ACCEPTED { detail }` (unknown workflow, invalid input, duplicate id) · 413 |
| `GET /v1/workflows/:id` | DPoP (always) + allow-list | Public projection from the orchestrator: id, workflow, status, step counters, `awaiting`, halt reason, error, timestamps — never the step outputs | 200 · 401 · 403 · 404 `WORKFLOW_NOT_FOUND` |
| `POST /v1/approvals/:requestId` | Slack signature **or** DPoP (always required, whatever the intent-side flag) | Authentication first, pending lookup second (no 401-vs-404 oracle). Slack: verify `X-Slack-Signature` + timestamp, parse interaction, request id must match → approver `slack:<user>`. Manual: DPoP proof bound to this URL from an allow-listed key (in live mode an empty allow-list disables manual approvals), body `{ approved, comment? }` → approver `jkt:<thumbprint>` — never taken from the body. Then `ApprovalSink.deliver(decision)`: the in-process registry first (agents running their own HITL), then the orchestrator by request id | 200 `{ requestId, approved, evidence, workflowId?, status? }` · 400 · 401 `SLACK_SIGNATURE_INVALID` / `DPOP_*` · 403 `MANUAL_APPROVAL_NOT_AUTHORIZED` · 404 `UNKNOWN_APPROVAL` · 409 `ALREADY_DECIDED` |

Body limit 1 MB; all responses are JSON with `cache-control: no-store`. `main.ts` serves (`AGENT_MODE=serve`
or live mode, where `ORCHESTRATOR_URL` is mandatory) or plays the self-demo (benign intent, injection,
mis-bound proof, missing proof) and exits.

## 11. Orchestrator runtime and API (`apps/temporal-orchestrator`)

* **Model** (`workflow.ts`): `WorkflowDefinition { name, version, inputSchema?, steps[{ name, activity, input? }] }`
  where `activity` is a name or a function of the input (dynamic routing, e.g. `${domain}.designService`) and
  `input(workflowInput, outputs, { workflowId })` builds the step input; `WorkflowState { status: RUNNING |
  SUSPENDED | COMPLETED | HALTED | FAILED, parent?, revision, currentStep, outputs, awaiting?, history[] }`.
* **Runtime** (`runtime.ts`): `start(name, input, id?, { background?, parent? })` validates the input against
  `inputSchema` (`WorkflowInputError`, nothing persisted), refuses an existing id, persists, then executes steps
  through the `ActivityExecutor`, persisting after each. A `suspended` result stores `awaiting` and returns;
  `signal(id, { type: 'approval', decision })` checks status/request id (and, with `requireVerifiedApprovals`,
  rejects approvals with unverified evidence), records the decision as the suspended step's output, halts on
  denial or continues; `signal(id, { type: 'child-completed', child })` gathers a child's outcome and resumes
  the parent when the last child has finished. `recover(id)` re-runs the in-flight step of a workflow left
  RUNNING by a crash. `background: true` returns as soon as the transition is persisted and continues in the
  background (`idle()` awaits those runs; the API and the graceful shutdown use it). `startChild()` is the
  `ChildWorkflowStarter` handed to local activities; a child's terminal state is signalled to its parent
  (retried on revision conflicts). `list()`, `findAwaiting(requestId)`, `missingActivities()` support the API.
* **Concurrency**: every state carries a `revision`; `store.save(state, expectedRevision)` is a compare-and-set,
  so of two concurrent signals exactly one advances the workflow and the other fails with `WorkflowStateError`.
* **Store** (`state_store.ts`): `InMemoryStateStore`; `FileStateStore(dir)` writes one JSON file per workflow
  atomically (uniquely named temp file, `fsync`, rename), checks the revision before writing (single-node
  guarantee) and rejects unsafe ids.
* **API** (`server.ts`, service token on every `/v1` route): `POST /v1/workflows { workflow, input, workflowId?,
  wait? }` → 202 (or 200 with `wait`), 404 `UNKNOWN_WORKFLOW`, 409 `WORKFLOW_CONFLICT`, 422
  `WORKFLOW_INPUT_INVALID`; `GET /v1/workflows` (summaries), `GET /v1/workflows/:id` (full state);
  `POST /v1/workflows/:id/signals`, `POST /v1/workflows/:id/recover`, `POST /v1/approvals/:requestId { decision }`
  (finds the suspended instance waiting for that request). `GET /healthz` lists the registered workflows, the
  executor's reach and any `missingActivities`.
* **Local activities** (`workflows/local_activities.ts`): `hitl.requestApproval` (generic gate: policy approval
  below `humanRequiredFrom`, otherwise notify + suspend), `hitl.requestCabApproval` (Build-vs-Buy context, halts
  on `BUY_SAAS`), `gitops.deploy`, `gitops.publishScaffold` (writes the scaffold under `GENERATED_DIR` when set,
  returns the simulated pull request), `fleet.developServices` (child per bounded context with a domain, suspends
  on `children`), `fleet.summariseServices`.
* **Workflows**: `Provision_Sovereign_Ledger` v2 (`assessTechDebt` → `evaluateBuildVsBuy` → `requestCabApproval`
  → `proposeTopology` → `scanDesign` → `deploy`; the LLD Agent 3 scans is built from Agent 2's topology and
  attributed to Agent 2, so a CRITICAL finding contains that agent), `Develop_Domain_Microservice` v1
  (`designService` → `scanDesign` → `requestApproval` → `generateService` → `publishScaffold`) and
  `Develop_Estate` v1 (`proposeTopology` → `developServices` → `summariseServices`). `createDemoActivities()`
  provides scripted stand-ins for every agent (governance and domain) so the orchestrator runs alone in mock
  mode; `main.ts` composes local activities + `HttpActivityInvoker(AGENT_ENDPOINTS)` (+ stand-ins when no
  endpoints are configured in mock mode).

## 12. Agents

Each agent is a class with injected dependencies and a `run()`/`handle()` method; `activities.ts` exposes the
work as namespaced activities, `main.ts` is the only place that knows about configuration and the demo input,
and `index.ts` is a side-effect-free barrel (the end-to-end suite composes the fleet from the barrels).

* **IngestionAgent** (`agent1`): validate webhook → `Sanitizer.redact` (warns with findings) → `askLlm(DomainInference)`
  → `JamaConnector.syncJiraToJama` (through the `JamaApi` port; `NEEDS_REVIEW` below confidence 0.85) →
  `generateTraceabilityMatrix` → `requirements.rtm.generated`.
* **TopographerAgent** (`agent2`): sanitise → `askSlm(TopologyExtraction)` → `askLlm(TopologySplit)` →
  `SchemaGenerator.generateForContext` (card schema for CDE contexts, account schema otherwise, none for
  RETIRE) → `topology.split.proposed`.
* **ScoperAgent** (`agent3`): validate → `TraGenerator.detectDeterministicViolations` (direct CDE query without
  FAPI 2.0; missing mTLS) → `askLlm(ComplianceVerdict)` → `TraGenerator.generate` merges model and rule codes
  (rule hits default to HIGH when the model said NONE) → halt + `compliance.tra.generated` → if severity ≥
  `killSwitchFrom` (CRITICAL) and an origin identity is present, `KillSwitch.execute`.
* **GovernorAgent** (`agent4`): sanitise → `askLlm(BuildAssessment)` → `StrategicDecisionHelper.evaluateBuildVsBuy`
  (weights 0.30/0.20/0.25/0.25, `BUILD_CUSTOM` when build ≥ buy) → risk (CRITICAL ≥ 5× / HIGH ≥ 1× the
  `highRiskBuildCostUsd`, or a thin margin) → `HitlManager` → `APPROVED_FOR_GITOPS` / `REJECTED_BY_HUMAN` /
  `BUY_SAAS` → `governance.decision`.
* **DoraAgent** (`agent5`): validate CDC event → `askLlm(TechRadarAssessment)` → `DebtCalculator`
  (base complexity 5, +10 monolith, +5 out-of-band deployment; risk 0.2 → 1.0 with direct DB coupling; TDI =
  complexity × risk; HOLD on coupling or bypass, ASSESS for uncoupled monoliths) → epic through `IssueTracker`
  (`JiraRestIssueTracker` in live mode when configured) when required → `techradar.assessed`.
* **Agent 4 split**: `assess()` is the model-scored, code-decided part without the human step — the activity the
  orchestrator calls before its own durable CAB gate; `run()` keeps the in-process `HitlManager` path.
* **Agent 3 as an activity**: `agent3.scanDesign` halts the workflow with the TRA summary (codes, risk id,
  severity, kill-switch outcome) when the pipeline must stop, and completes with the verdict otherwise. Its
  verdict uses `cache: 'exact'`: a design that differs by one fact is a different decision.

### 12.1 Domain developer agents (`apps/domain-agent`)

One codebase, one worker per domain (`REDBANK_DOMAIN`), activities `<domain>.designService`,
`<domain>.generateService`, `<domain>.developService`.

* **Catalogue** (`shared-core/schema/domains.ts`): `DomainProfile { bianServiceDomains, dataClassification,
  pciScope, regulations, externalApiProfile, topicPrefix, sensitiveFields, forbiddenFields, baseRiskLevel,
  keywords }` for `accounts`, `cards` (CDE), `payments`, `lending`, `customer`, `ledger` (internal only) and
  `open-finance`; `inferDomainId()` maps a bounded-context name by keyword.
* **Contracts** (`schemas.ts`): `ServiceRequest { domain, boundedContext, requirements, estate?, existingSchema?,
  serviceName? }`; `ServiceDesign` (the model's proposal: kebab-case `serviceName`, BIAN service domain,
  aggregates with typed and classified fields, commands with the events they emit, queries, events,
  dependencies, `security { externalExposure, authentication, dataResidency }`); `ServiceBlueprint` (design
  after policy + `adjustments[]`, `riskLevel`, `pciScope`, `regulations`, `fingerprint`).
* **Policy** (`policy.ts`, deterministic): domain prefix on the service name (unless requested), dangling
  aggregate/event references repaired, forbidden fields removed (`pci.sad-storage`, blocking), sensitive or
  RESTRICTED fields protected (`TOKENISED` for PAN-like, `HASHED` for secrets, `ENCRYPTED` otherwise),
  external exposure removed for `INTERNAL_ONLY` domains (blocking), authentication `FAPI2` when external else
  `MTLS_INTERNAL`, residency `UAE`; risk = domain base, raised to HIGH with RESTRICTED data and to CRITICAL
  (CDE) / HIGH for blocking repairs. Every change is an adjustment `{ rule, detail, severity }`.
* **Generator** (`generator.ts`, byte-deterministic): README, `docs/COMPLIANCE.md` (regulation → control,
  restricted-data inventory), `openapi.yaml` (3.1; `POST /v1/<aggregates>/<command>`, `GET …/<query>`, FAPI 2.0
  OAuth2 + DPoP scheme or `mutualTLS`; tokenised fields exposed as `<field>Token` + `<field>Masked`),
  `asyncapi.yaml` (3.0; `<topicPrefix>.<event-kebab>`), `db/migrations/0001_init.sql` (`*_token`, `*_enc`,
  `*_hash` columns with classification comments, outbox, command audit), `src/domain/types.ts` (Zod),
  `src/api/server.ts` (`node:http`, handlers interface with `NotImplementedError` defaults, DPoP verification
  through `@redbank/security-lib` or mesh identity via `x-forwarded-client-cert`), `src/events/outbox.ts`,
  `tests/contract.test.ts`, `package.json` (ESM, NodeNext), `tsconfig.json`, `Dockerfile`, CI workflow,
  `deploy/k8s/{kustomization,deployment,security}.yaml` (STRICT mTLS, caller allow-list, default-deny egress),
  `scaffold.manifest.json` (sha256 per file, design fingerprint).
* **Agent** (`agent.ts`): `design()` (mask PII → prompt with the domain profile → `askLlm(ServiceDesign,
  cache: 'exact')` → policy → `service.designed`), `generate()` (validated blueprint → files + manifest),
  `develop()` (both; writes `<outputDir>/<serviceName>/` when configured → `service.scaffolded`). Requests for
  another domain are refused.

* `tsc -b` with project references (`tsconfig.json` at the root lists every workspace; each workspace
  references the packages it imports), `composite`/`declaration`/`sourceMap` on, `types: ["node"]`
  (required by TypeScript ≥ 6), CommonJS output (`module: Node16` without `"type": "module"`).
* Images: root `Dockerfile` (`ARG APP`), build stage installs workspaces and compiles, prunes tests and dev
  dependencies; runtime stage is `node:22-slim`, non-root, `REDBANK_MODE=live`, `AGENT_MODE=serve`,
  `LOG_FORMAT=json`, with a health check on the app's own port (`node apps/<app>/dist/main.js`).
  `apps/<app>/Dockerfile` are copies with `APP` preset.
* `docker-compose.yml`: the whole fleet in serve mode — `gateway` (8080), `orchestrator` (with
  `AGENT_ENDPOINTS` and `GENERATED_DIR` on its volume), five governance agents and seven domain agents (one
  `domain-<id>` service per `REDBANK_DOMAIN`); `--profile infra` adds pgvector with `data/migrations` applied.
* `deploy/k8s`: Kustomize base (namespaces `gateway` / `orchestration` / `agents`, ConfigMap and Secret
  templates, Deployments and Services, orchestrator PVC, Agent 3 kill-switch RBAC, Istio STRICT and caller
  allow-lists, default-deny NetworkPolicies, Prometheus `PodMonitor`) with `mock` and `live` overlays.
