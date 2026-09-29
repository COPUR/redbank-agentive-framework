# Low-Level Design (LLD)

**System:** RedBank Agentive-Architecture-Framework · **Version:** 2.4.0 · **Classification:** RESTRICTED / INTERNAL

This document describes the code as it is. Every section names the module it documents; when in doubt, the
tests next to each module (`*.test.ts`) are the executable specification. Target-state material that is not
yet implemented is confined to [HLD.md](HLD.md) and [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md).

## 1. Module map

```text
packages/shared-core/src
├── logger.ts                  ConsoleLogger (text|json), redactor hook, child context, silentLogger
├── errors.ts                  RedBankError hierarchy with stable codes (LLM_OUTPUT_INVALID, APPROVAL_DENIED, …)
├── config.ts                  loadConfig(): Zod-validated environment → RuntimeConfig; mockConfig()
├── ports/                     llm (tiers guard|slm|llm|vision|cloud, content parts, priorities), embeddings, cache, approval
│                              (+ wire schemas), events (Topics catalogue, dead letters), intents (+ attachments), activities
│                              (ActivityResult, ActivityExecutor, registry, local/composite executors), notifications,
│                              regulatory (RegulatoryCorpus), git (GitProvider, PullRequestSpec)
├── adapters/
│   ├── llm/                   scripted_llm (fixtures + failure scripts), openai_compatible (vLLM/SGLang engine profiles,
│   │                          circuit breaker, cached_tokens), tiered_provider (local tiers → engine, cloud tier fenced)
│   ├── embeddings/            hashing_embeddings (offline), openai_compatible_embeddings
│   ├── cache/                 in_memory_cache_store, pgvector_cache_store (SqlExecutor, freeze check)
│   ├── sql/                   pg_executor (optional `pg` driver, pool), migrations (checksum-tracked runner)
│   ├── regulatory/            in_memory_corpus (seeded rule set), pgvector_corpus
│   ├── git/                   simulated_provider, github_provider (Git Data + Pulls API, idempotent)
│   ├── approval/              pending_approvals (registry), auto_approve, registry_gateway, slack (+ signatures)
│   ├── notifications/         log_notifier, slack_notifier (ask without waiting: durable workflows)
│   └── events/                in_memory_bus, kafka_rest_bus (Kafka REST proxy); failing handlers → redbank.deadletter
├── cognitive/
│   ├── cognitive_client.ts    askJson / askSlm / askLlm / askVision — cache → prefill + context → contract → grounding →
│   │                          self-healing → cascade (escalateTo); cache: true | 'exact' | false
│   ├── grounding.ts           vocabularyGrounding, semanticVocabularyGrounding, citationGrounding, numericBounds, consistency
│   ├── semantic_cache.ts      namespace hashing, exact + similarity lookup (exactOnly), remember()
│   ├── cost_ledger.ts         per-call pricing, totals by agent/tier, cache savings, Prometheus counters
│   ├── hitl_manager.ts        risk policy (humanRequiredFrom) + ApprovalGateway + decision events
│   └── prompting.ts           prefill-first system prompt (+ request context last), error amendment, JSON extraction
├── knowledge/
│   ├── ubiquitous_language.ts GlossaryTerm, catalogue vocabulary per domain, InMemoryUbiquitousLanguage, merge rules
│   ├── sql_language.ts        SqlUbiquitousLanguage (domain_glossary)
│   ├── skills.ts              SKILL_CATALOGUE: learning and analysis skills per domain, renderSkills
│   ├── prefill.ts             buildDomainPrefill(): domain frame → language → skills; extraction/analysis contracts
│   ├── vocabulary_index.ts    VocabularyIndex port, hybrid search (lexical IDF-weighted + cosine, RRF / weighted), in-memory adapter
│   ├── pgvector_vocabulary_index.ts  domain_vocabulary_embeddings (HNSW cosine), incremental upsert
│   └── prompt_matching.ts     VocabularyMatcher: matchPrompt (relevant-vocabulary block), canonical (nearest term)
├── http/
│   ├── server.ts              JsonRouter (list), createJsonServer (bounded bodies, Zod bodies, error mapping + headers, /metrics)
│   ├── client.ts              JsonHttpClient (retries, typed responses, RemoteCallError with {message} bodies)
│   ├── rate_limit.ts          TokenBucketRateLimiter (LRU-bounded buckets), RateLimitedError (429 + Retry-After)
│   ├── service_auth.ts        ServiceAuth (constant-time bearer token), resolveServiceToken
│   ├── activity_server.ts     createActivityServer(): POST /v1/activities/:name for a worker (+ extra routes)
│   ├── activity_client.ts     HttpActivityInvoker (namespace → worker URL), parseAgentEndpoints, retryability mapping
│   └── errors.ts              HttpError (+ headers), PayloadTooLargeError, RemoteCallError
├── schema/                    json_schema.ts (Zod → JSON Schema subset), domain.ts (shared contracts), domains.ts (domain catalogue)
├── metrics.ts                 dependency-free Prometheus registry (counters, gauges, histograms)
├── util/file_map.ts           writeFileMap(): safe writer for generated file sets
├── cli/migrate.ts             npm run db:migrate
├── runtime.ts                 createRuntime(): composition root per mode (language, vocabulary, regulatory, tiered provider)
├── bootstrap.ts               bootstrapAgent(): config → pool → runtime → main | serve (activities, routes, background) → audit → FinOps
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
apps/agent-gateway/src         server.ts (routes, rate limit, attachments), openapi.ts, ports.ts, orchestrator_client.ts, approval_sinks.ts, dispatcher.ts, main.ts
apps/temporal-orchestrator/src workflow.ts (model), state_store.ts, runtime.ts, server.ts (API), main.ts,
                               workflows/{local_activities, provision_sovereign_ledger, develop_domain_microservice, develop_estate}.ts
apps/console-ui/src            approvals.ts (HITL queue derived from suspended workflows), metrics.ts (scrape + fold), orchestrator.ts (client),
                               identity.ts (proxy header → user), server.ts (BFF routes + static page), main.ts; public/{index.html, styles.css, app.js}
tools/e2e/src                  fleet.test.ts — gateway + orchestrator + 12 workers over real sockets;
                               fitness.test.ts — architecture fitness functions (the ADRs' Governance lines)
```

Dependency direction: apps → security-lib → shared-core → (zod, node built-ins). No package depends on an
app; shared-core has no dependency on security-lib (the logger's redactor is injected to keep it that way).

## 2. Runtime composition

`createRuntime(config, options)` (`runtime.ts`) selects one adapter per port:

| Port | Mock mode | Live mode |
| :-- | :-- | :-- |
| `LlmProvider` | `ScriptedLlmProvider(mockRules)` (serves the `cloud` tier from rules too) | `OpenAiCompatibleLlmProvider` with the `INFERENCE_ENGINE` profile; wrapped in `TieredLlmProvider` with an external `cloud` provider when `CLOUD_LLM_ALLOWED=true` (a redactor is mandatory) |
| `EmbeddingProvider` | `HashingEmbeddingProvider(256)` | `OpenAiCompatibleEmbeddingProvider` if `VLLM_MODEL_EMBEDDING`, else hashing |
| `SemanticCacheStore` | `InMemoryCacheStore` | `PgVectorCacheStore` when `DATABASE_URL` (pool opened by the bootstrap), else in-memory |
| `UbiquitousLanguage` | `InMemoryUbiquitousLanguage` (catalogue) | `SqlUbiquitousLanguage` when `DATABASE_URL`, else in-memory |
| `VocabularyIndex` | `InMemoryVocabularyIndex` | `PgVectorVocabularyIndex` when `DATABASE_URL`, else in-memory |
| `RegulatoryCorpus` | `InMemoryRegulatoryCorpus` (seeded) | `PgVectorRegulatoryCorpus` when `DATABASE_URL`, else in-memory |
| `ApprovalGateway` | `AutoApproveGateway` | `SlackApprovalGateway` if `SLACK_WEBHOOK_URL`, else `RegistryApprovalGateway` |
| `ApprovalNotifier` | `LogApprovalNotifier` | `SlackApprovalNotifier` if `SLACK_WEBHOOK_URL`, else log |
| `EventBus` | `InMemoryEventBus` | `KafkaRestEventBus` if `KAFKA_REST_URL`, else in-memory (warning) |
| service token | development token (warning) | `INTERNAL_SERVICE_TOKEN` (required) |

The returned `Runtime` exposes `cognitive`, `cache`, `costs`, `hitl`, `approvals` (the pending registry),
`notifier`, `events`, `language`, `vocabulary` (a `VocabularyMatcher` over the language and the index),
`regulatory`, `serviceToken`, `sql`, `fetchImpl`, `logger`, `describe()` and `close()`.
`createSecurityRuntime(runtime)` (security-lib) adds the prompt guard (heuristics; plus the classifier in
live mode), the kill switch (simulated adapters in mock mode; in live mode `IstioIdentityRevoker` and
`KubernetesWorkloadController` when `KUBERNETES_*` are set, `KafkaRestAdminSeverer` when `KAFKA_CLUSTER_ID`
is set, `PgVectorMemoryFreezer` when a `SqlExecutor` was injected, unconfigured placeholders otherwise) and
the DPoP replay cache. `bootstrapAgent()` wraps an agent's `main` with configuration loading, runtime
creation, the `agent.run.completed` audit event, the FinOps summary line and the process exit code; with
`activities` and `AGENT_MODE=serve` it serves the activities (`createActivityServer`) until SIGTERM instead,
plus any extra `routes` (Agent 1's Jira webhook) and `background` consumers (Agent 5's CDC subscription). In
live mode with `DATABASE_URL` it opens the pool (`createSqlExecutor`, optional `pg`) before the runtime and
closes it afterwards; process-level failure handlers turn an unhandled error into a FAILED run and stop a
serving worker.

## 3. The cognitive loop: `CognitiveClient.askJson()`

```ts
const result = await runtime.cognitive.askLlm(prompt, {
    schema: ServiceDesignSchema,            // z.ZodType — the contract
    schemaName: 'ServiceDesign',            // part of the cache namespace and the logs
    prefill,                                // stable domain prefix: ubiquitous language + skills (prefix caching)
    context: matched.rendered,              // request-specific: the vocabulary matched to this request (placed last)
    instructions: 'You are a senior domain engineer …',
    priority: 'batch',                      // scheduling hint for engines that support one
    cache: 'exact',                         // control decision: identical prompts only (ADR 0010)
    grounding: { checks: [semanticVocabularyGrounding(…), citationGrounding(…)], onFailure: 'report' },
    escalateTo: 'cloud',                    // default when CLOUD_LLM_ALLOWED; `false` keeps the call local
    maxRetries: 3                           // default LLM_MAX_RETRIES
});
// result: { data, tier, model, attempts, cached, similarity?, costUsd, usage, rawText, grounding?, escalated? }
```

1. **Cache lookup** in namespace `${agentId}:${schemaName}:${tier}:${contractHash}` — the contract hash covers
   the JSON Schema, the instructions and the prefill, so any change to them is a new intent space; the cache
   text is the prompt plus digests of the attachments and the context (skipped with `cache: false`). A hit is
   re-validated with `schema.safeParse` and re-grounded for the current prompt; a stale hit is evicted and the
   call proceeds as a miss *for the current prompt* (its own hash and embedding). A failing cache store logs a
   warning and counts as a miss; inference never depends on the cache being up.
2. **Conversation** = system prompt (`buildJsonSystemPrompt`: prefill → task rules → the JSON Schema produced
   by `zodToJsonSchema(schema)` → request context) + user prompt (text, or text + image parts for the `vision`
   tier). `responseFormat` is `json_schema` when `VLLM_STRUCTURED_OUTPUT=json_schema`, otherwise
   `json_object`; the engine profile decides the exact flags.
3. **Attempt loop** over the cascade stages (primary tier × `maxRetries`, then the escalation tier ×
   `escalationAttempts` when configured and served): `provider.complete()` → `CostLedger.record()` →
   `extractJsonCandidate()` (strips fences / prose around the object) → `JSON.parse` → `schema.safeParse` →
   `runGroundingChecks()`.
   * Parse, validation or grounding failure → `amendMessagesWithError()` appends the rejected output as an
     assistant turn and the issues (`summariseZodError`, grounding messages with the suggested canonical term)
     as a user turn; the loop continues on the same tier while attempts remain, then on the next stage with
     the whole history (`escalated: { from, to, reason }`, metric `inference_escalations_total`).
   * Retryable `LlmTransportError` → exponential backoff (100 ms · 2ⁿ, capped at 2 s) and retry; non-retryable
     (circuit open, unsupported tier, refused cloud request) → rethrown.
4. **Success** → `SemanticCache.remember()` (grounded answers only, reusing the hash/embedding computed at
   lookup) → result with `grounding: { grounded: true, rejectedAttempts }`.
5. **Exhaustion** → `LlmOutputInvalidError { attempts, lastRawOutput, issues }`; with
   `grounding.onFailure: 'report'` the last validated answer is returned instead, flagged `grounded: false`
   with its issues, for a human to decide (never cached).

Sequence: ![Recovery loop](seq_recovery.svg)

### 3.1 Providers

* `ScriptedLlmProvider(rules, { fallback?, latencyMs? })` matches a rule (`tier`, `when`: substring, RegExp or
  predicate) against the **first** user message, so a rule stays matched across self-healing retries. A rule's
  `failFirst: { attempts, mode }` produces `malformed_json`, a `schema_violation` payload or a `transport_error`
  for the first N attempts, which is how the demos exercise the real recovery loop. Every request is recorded
  in `calls`, and the tests assert on the amended prompts.
* `OpenAiCompatibleLlmProvider` posts `{ model, messages, temperature, max_tokens?, response_format?, priority? }`
  to `${baseUrl}/chat/completions` with `AbortSignal.timeout`, maps non-2xx to `LlmTransportError` (retryable
  for 5xx/429), reads `choices[0].message.content` and `usage` (falling back to estimates, flagged `estimated`;
  `prompt_tokens_details.cached_tokens` when the engine reports its prefix-cache hits). The engine profile
  (`ENGINE_PROFILES[INFERENCE_ENGINE]`) shapes `response_format` and `priority` (ADR 0012); a circuit breaker
  opens after `LLM_CIRCUIT_BREAKER_FAILURES` consecutive transport failures and fails fast for
  `LLM_CIRCUIT_BREAKER_RESET_MS` (state in `circuitState`, metric `inference_circuit_events_total`).
* `TieredLlmProvider` routes every local tier to the engine and the `cloud` tier to an external provider that
  exists only when `CLOUD_LLM_ALLOWED=true`: text parts pass the redactor, image parts are refused, every
  request is counted (`inference_cloud_requests_total`) and logged at warn level (ADR 0013).

### 3.3 Grounding (`cognitive/grounding.ts`)

Checks run after Zod validation and produce `GroundingIssue { check, path, message, term?, suggestion? }`:

* `vocabularyGrounding({ vocabulary, select })` — every word of every selected identifier must be in the
  vocabulary (the request's words plus the glossary's, both normalised once: lower-case, British/American
  folding, light stemming) or be a generic token (`id`, `status`, `date`, …); a known compound (`emiratesId`)
  is grounded as a whole.
* `semanticVocabularyGrounding({ …, canonical })` — the same, then the vector index: an identifier with a
  near neighbour above the canonical threshold gets `suggestion` and a message naming the term to use.
* `citationGrounding({ select, resolve })` — references (rule ids, database names) must resolve.
* `numericBounds({ select, min, max })` and `consistency(name, predicate)` for figures and cross-field rules.

### 3.4 Knowledge (`knowledge/`)

* **Ubiquitous language**: `GlossaryTerm { term, definition, domain, boundedContext?, kind, aliases, source,
  confidence, learnedAt }`; sources rank `learned < catalogue < approved-design < human`, and `mergeTerm`
  lets a higher-ranked source overwrite while aliases accumulate. `vocabularyOf(terms)` is the word set the
  grounding check uses.
* **Prefill**: `buildDomainPrefill({ profile, terms, skills, boundedContext })` renders the domain frame, the
  glossary by kind and the skills — sorted, timestamp-free, so it is byte-identical across requests.
* **Vocabulary index**: `termDocument(term)` is the embedded text; `search(domain, query, { k, threshold,
  boundedContext, strategy, mode })` returns `VocabularyMatch { term, score, lexical, semantic, matchedBy }`.
  Prompt mode: lexical = whole term/alias/phrase match (1) or IDF-weighted word coverage; fusion = RRF.
  Identifier mode: lexical = Jaccard word overlap; fusion = 0.7 · semantic + 0.3 · lexical. `index()` embeds
  only documents whose fingerprint changed and removes departed terms; the pgvector adapter upserts by
  `(domain, term_key)` and takes candidates from `ORDER BY embedding <=> $query`.
* **Matcher**: `VocabularyMatcher.matchPrompt()` (ensures the index, searches, renders the block) and
  `canonical()` (identifier mode, k = 1, threshold 0.55).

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
* `ApprovalDecision.evidence = { type: 'mock' | 'policy' | 'slack-signature' | 'manual-callback' | 'console-sso', verified }`.
  Only decisions that arrived through a verified channel are `verified: true`; Agent 4 logs which it received.
  `console-sso` is the console's channel (§13): verified only when the console trusts the identity-aware
  proxy in front of it.
* A workflow suspended on an approval carries a structured `awaiting` (`requestId`, `context`, `riskLevel`,
  `agentId`, `requestedAt`, `metadata { kind: 'approval-gate' | 'grounding-review' | 'domain-assignment', subject,
  … }`), which is what the console's queue is made of — the orchestrator's state is the only record of what
  is pending.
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
| `GET /healthz` · `GET /metrics` · `GET /openapi.json` | none | Liveness and adapter summary; Prometheus exposition; the OpenAPI 3.1 document (`servers` = `GATEWAY_PUBLIC_URL`, security schemes `dpop` and `slackSignature`; start-up warns about any served route missing from it) | 200 |
| `POST /v1/intents` `{ intent, payload, subject?, attachments? }` | `DPoP` header (always in live mode; mock mode may relax it with `GATEWAY_REQUIRE_DPOP=false`) | Verify proof (`htu = GATEWAY_PUBLIC_URL/v1/intents`) → key allow-list (`GATEWAY_ALLOWED_JKTS`, when set) → rate limit (`jkt:<thumbprint>`) → validate envelope → attachments: MIME allow-list, `GATEWAY_MAX_ATTACHMENTS`, decoded bytes ≤ `GATEWAY_MAX_ATTACHMENT_BYTES`, object payload required → `promptGuard.inspect()` on the payload text, every attachment description and every text attachment → `dispatcher.dispatch()`; the `OrchestratorClient` starts the workflow named by `intent` with id `wf-<intentId>` and `payload` (+ `attachments`) as input | 202 `{ intentId, workflowId, guard, attachments }` · 400 `INVALID_INTENT` / `INVALID_ATTACHMENT` / `MALFORMED_JSON` · 401 `DPOP_REQUIRED` / `DPOP_INVALID` · 403 `KEY_NOT_AUTHORIZED` / `PAYLOAD_REJECTED { category }` · 409 `NOT_ACCEPTED { detail }` (unknown workflow, invalid input, duplicate id) · 413 · 429 `RATE_LIMITED` (+ `Retry-After`) |
| `GET /v1/workflows/:id` | DPoP (always) + allow-list | Public projection from the orchestrator: id, workflow, status, step counters, `awaiting`, halt reason, error, timestamps — never the step outputs | 200 · 401 · 403 · 404 `WORKFLOW_NOT_FOUND` |
| `POST /v1/approvals/:requestId` | Slack signature **or** DPoP (always required, whatever the intent-side flag) | Authentication first, pending lookup second (no 401-vs-404 oracle). Slack: verify `X-Slack-Signature` + timestamp, parse interaction, request id must match → approver `slack:<user>`. Manual: DPoP proof bound to this URL from an allow-listed key (in live mode an empty allow-list disables manual approvals), body `{ approved, comment? }` → approver `jkt:<thumbprint>` — never taken from the body. Then `ApprovalSink.deliver(decision)`: the in-process registry first (agents running their own HITL), then the orchestrator by request id | 200 `{ requestId, approved, evidence, workflowId?, status? }` · 400 · 401 `SLACK_SIGNATURE_INVALID` / `DPOP_*` · 403 `MANUAL_APPROVAL_NOT_AUTHORIZED` · 404 `UNKNOWN_APPROVAL` · 409 `ALREADY_DECIDED` |

Body limit 1 MB plus the configured attachment allowance; all responses are JSON with `cache-control:
no-store` (the OpenAPI document is cacheable for five minutes). The rate limiter (`TokenBucketRateLimiter`,
per replica, LRU-bounded to 10 000 buckets) charges authenticated requests to the proof key or the Slack
channel and failed authentications to the source address (`GATEWAY_TRUST_PROXY` selects the first
`X-Forwarded-For` hop), so floods of forged proofs are answered with 429 before any further signature check.
`main.ts` serves (`AGENT_MODE=serve` or live mode, where `ORCHESTRATOR_URL` is mandatory) or plays the
self-demo (benign intent, a diagram attachment, an injection in a text attachment, an injection in the
payload, mis-bound proof, missing proof) and exits.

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
  `generateTraceabilityMatrix` → `requirements.rtm.generated`. In serve mode `registerJiraWebhook` adds
  `POST /v1/webhooks/jira`: `X-Hub-Signature` (HMAC-SHA256 over the raw body with `JIRA_WEBHOOK_SECRET`;
  503 in live mode until it is set), issue events only, ADF descriptions flattened to text, 202 with the RTM row.
* **TopographerAgent** (`agent2`): sanitise → `askVision(DiagramReading)` per attached diagram → `askSlm(TopologyExtraction)`
  grounded in the export and the diagram readings (vocabulary check) → `askLlm(TopologySplit)` grounded in the
  extracted inventory (citation check) → `SchemaGenerator.generateForContext` (card schema for CDE contexts,
  account schema otherwise, none for RETIRE) → `renderContextMap` (Mermaid: one subgraph per domain, CDE
  contexts outlined, databases as cylinders) → `topology.split.proposed`.
* **ScoperAgent** (`agent3`): validate → `TraGenerator.detectDeterministicViolations` (direct CDE query without
  FAPI 2.0; missing mTLS) → `RegulatoryCorpus.search` (the rules relevant to the design, into the prompt as
  `references`) → `askLlm(ComplianceVerdict)` with citation grounding against the corpus → `TraGenerator.generate`
  merges model and rule codes (rule hits default to HIGH when the model said NONE) → halt +
  `compliance.tra.generated` → if severity ≥ `killSwitchFrom` (CRITICAL) and an origin identity is present,
  `KillSwitch.execute`.
* **GovernorAgent** (`agent4`): sanitise → `askLlm(BuildAssessment)` → `StrategicDecisionHelper.evaluateBuildVsBuy`
  (weights 0.30/0.20/0.25/0.25, `BUILD_CUSTOM` when build ≥ buy) → risk (CRITICAL ≥ 5× / HIGH ≥ 1× the
  `highRiskBuildCostUsd`, or a thin margin) → `HitlManager` → `APPROVED_FOR_GITOPS` / `REJECTED_BY_HUMAN` /
  `BUY_SAAS` → `governance.decision`.
* **DoraAgent** (`agent5`): validate CDC event → `askLlm(TechRadarAssessment)` → `DebtCalculator`
  (base complexity 5, +10 monolith, +5 out-of-band deployment; risk 0.2 → 1.0 with direct DB coupling; TDI =
  complexity × risk; HOLD on coupling or bypass, ASSESS for uncoupled monoliths) → epic through `IssueTracker`
  (`JiraRestIssueTracker` in live mode when configured) when required → `techradar.assessed`. In serve mode
  `subscribeToCdc` consumes `redbank.cmdb.cdc` in the background and assesses every change event.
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
* **Agent** (`agent.ts`): `design()` = learning skill (`askSlm(GlossaryExtraction)` grounded in the input;
  accepted terms `learn()`ed into the language, scoped to the bounded context) → prefill from the language
  and the analysis skills → analysis skill (`askLlm(BoundaryAnalysis)`, the context map) →
  `vocabulary.matchPrompt()` (the terms this request is about, as `context`) → `askLlm(ServiceDesign, cache:
  'exact', grounding: [semantic design vocabulary, dependency vocabulary], onFailure: 'report')` → policy →
  `service.designed` (with `matchedTerms`, `grounding`); `generate(blueprint, { acceptedTerms, acceptedBy })`
  (human-accepted terms enter the language as `human`, the approved design's aggregates, commands and events
  as `approved-design`; validated blueprint → files + manifest, including `docs/BOUNDARIES.md` and
  `docs/CONTEXT_MAP.mmd`), `develop()` (both; writes `<outputDir>/<serviceName>/` when configured →
  `service.scaffolded`). Requests for another domain are refused.

## 13. Console (`apps/console-ui`)

The console is the surface for the people the workflows wait on. It is a **backend-for-frontend**: the
process holds the internal service token and the fleet's addresses; the browser receives a static page and
talks only to the console. Nothing is stored in the console — the HITL queue is *derived* from the
orchestrator's suspended workflows, decisions are recorded by the orchestrator in the workflow outputs, and
the observation view is one on-demand scrape of every service's `/healthz` and `/metrics` (Prometheus keeps
the history).

| Route | Behaviour | Responses |
| :-- | :-- | :-- |
| `GET /healthz` · `GET /metrics` | Liveness with the configuration summary; Prometheus exposition (`console_decisions_total{kind,outcome}`) | 200 |
| `GET /api/session` | Who the console thinks you are (`resolveUser()`: the proxy header when present and well-formed, otherwise the development user), the mode, the version, whether decisions count as verified, and the notice to show | 200 |
| `GET /api/approvals` | `states()` → `toPendingApproval()` per suspended workflow: kind (`cab-gate`, `grounding-review`, `domain-assignment`, `approval`) from `awaiting.metadata.kind` or the context prefix; subject, risk, requester, agent, `requestedAt` (from `awaiting`, the history's suspension entry, or `updatedAt`); kind-specific detail shaped from the earlier steps' outputs — design summary (`designService.blueprint`), regulatory scan (`scanDesign.verdict` / `tra`), build-vs-buy (`evaluateBuildVsBuy.matrix`), tech debt (`assessTechDebt.debt`), ungrounded terms with path, message and the closest known term (`metadata.issues`), unmapped contexts with the domains to pick from and what is already mapped (`proposeTopology`) | 200 `{ pending, count, takenAt }` · 502 `ORCHESTRATOR_UNAVAILABLE` |
| `POST /api/approvals/:id/decision` `{ approved, comment?, assignments? }` | Requires `x-requested-with: console` (a same-origin fetch sets it; a cross-site form cannot) and a user (401 otherwise). Domain assignments are composed into the `<context>=<domain>; …` comment `fleet.assignDomains` parses (the note on its own line). Delivered as `approver: console:<user>`, `evidence: { type: 'console-sso', verified }` to `POST /v1/approvals/:id` | 200 `{ workflowId, requestId, status, decision }` · 400 · 401 `NOT_SIGNED_IN` · 403 `FORBIDDEN` · 404 `UNKNOWN_APPROVAL` · 409 `ALREADY_DECIDED` · 502 |
| `GET /api/decisions` | Every `approval` found in any workflow output (`decisionsOf()`), newest first, with subject, approver, evidence and step | 200 |
| `GET /api/workflows` · `GET /api/workflows/:id` | Summaries sorted by `updatedAt` with a `byStatus` breakdown; one full state with `timelineOf(history)`: one row per step with outcome (`running`, `suspended`, `completed`, `halted`, `failed`), duration, retries and the time spent suspended (workflow-level `halted`/`failed` close the in-flight step) | 200 · 404 |
| `POST /api/workflows/:id/recover` | Same-origin header + user; re-runs the in-flight step of a RUNNING workflow through the orchestrator | 200 · 403 · 404 · 409 `NOT_RECOVERABLE` |
| `GET /api/observation` | `observe(targets)`: concurrent scrape of orchestrator, gateway (`GATEWAY_URL`) and every `AGENT_ENDPOINTS` entry (a target that does not answer is reported down, never thrown); samples tagged with the target name and folded by `summarise()` into inference tiers (calls, cost, prompt/cached/completion tokens, p50/p95 from `inference_request_duration_seconds`), cache, escalations, cloud requests, circuit events, grounding outcomes and issues, vocabulary lookups and prompt matches, gateway intents/approvals/rate limiting/webhooks, workflow transitions, signals, retries, activities, dead letters, kill switch, pull requests, HTTP requests and 5xx per target | 200 |
| `GET /*` | The static page (`public/`): `index.html`, `styles.css`, `app.js`; unknown extension-less paths fall back to the page, `/api/*` never does, unknown extensions and any path escaping the directory are refused (`resolveStaticFile()`) | 200 · 404 |

Identity (`identity.ts`): the console never authenticates humans. Behind the identity-aware proxy
(`CONSOLE_TRUST_PROXY_AUTH=true`; the mesh policy makes the ingress gateway the console's only caller) the
`CONSOLE_USER_HEADER` value is the identity and the evidence is verified. Otherwise the header — or
`dev.user` — is a label, the evidence is unverified and a live orchestrator converts the approval into a
denial (§7), which is the safe failure. The page shows which of the two it is in the session chip and the
banner.

The page (`public/app.js`, no build step, no dependencies) renders three views from the API: **Approvals**
(filterable queue, detail panel with the evidence for the kind, two-step approve/deny with a comment, domain
pickers for assignments, a prefill of suggested term replacements for design reviews, recent decisions),
**Observation** (KPI tiles, single-colour bar charts drawn as inline SVG at the figure's real width with hover
tooltips and a table view under each, status colours only for states and always with an icon and label, the
services table) and **Workflows** (status tiles that filter, the table, the step timeline, history, outputs,
recovery). Everything from the API lands in the DOM through `textContent`; polling pauses when the tab is
hidden; a refresh that changes nothing leaves a comment being typed alone.

`main.ts` serves (`AGENT_MODE=serve` or live mode; `ORCHESTRATOR_URL` is mandatory) or plays the self-demo: a
scripted orchestrator that checks the service token and holds one estate workflow waiting on a domain
assignment; the console takes the decision through its own API and the demo verifies the orchestrator
received it.

## 14. Build and delivery

* `tsc -b` with project references (`tsconfig.json` at the root lists every workspace; each workspace
  references the packages it imports), `composite`/`declaration`/`sourceMap` on, `types: ["node"]`
  (required by TypeScript ≥ 6), CommonJS output (`module: Node16` without `"type": "module"`).
* Images: root `Dockerfile` (`ARG APP`), build stage installs workspaces and compiles, prunes tests and dev
  dependencies and copies every `apps/<app>/public` into its `dist/public`; runtime stage is `node:22-slim`,
  non-root, `REDBANK_MODE=live`, `AGENT_MODE=serve`, `LOG_FORMAT=json`, with a health check on the app's own
  port (`node apps/<app>/dist/main.js`). `apps/<app>/Dockerfile` are copies with `APP` preset.
* `docker-compose.yml`: the whole fleet in serve mode — `gateway` (8080), `orchestrator` (with
  `AGENT_ENDPOINTS` and `GENERATED_DIR` on its volume), `console` (8083, in front of the orchestrator, the
  gateway and every agent), five governance agents and seven domain agents (one `domain-<id>` service per
  `REDBANK_DOMAIN`); `--profile infra` adds pgvector with `data/migrations` applied.
* `deploy/k8s`: Kustomize base (namespaces `gateway` / `orchestration` / `agents` / `console`, ConfigMap and
  Secret templates, Deployments and Services, the orchestrator as a one-replica StatefulSet with its own
  volume, the console reachable only from the identity-aware ingress and allowed only to read workflows,
  deliver decisions, recover and scrape, Agent 3 kill-switch RBAC, Istio STRICT and caller allow-lists,
  default-deny NetworkPolicies, Prometheus `PodMonitor`) with `mock` and `live` overlays; the live overlay
  deletes the template Secrets (`$patch: delete`) and adds `ExternalSecret`s from AWS Secrets Manager plus the
  live configuration (engine, embeddings, Git provider, rate limit, `CLOUD_LLM_ALLOWED=false`,
  `CONSOLE_TRUST_PROXY_AUTH=true`).
* `deploy/argocd`: `AppProject` (repository, destinations, cluster-scoped kinds, roles) and two `Application`s
  (mock: automated prune + self-heal from `master`; live: manual sync from a release tag).
