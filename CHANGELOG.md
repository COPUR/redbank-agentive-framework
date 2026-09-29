# Changelog

All notable changes to this repository. Versions follow the root `package.json`.

## 2.4.0 — 2026-09-29

2.3.0 made the fleet deployable. 2.4.0 gives it a face for the people it waits on: a console with the
human-in-the-loop approval queue and an observation dashboard, delivered as a fifteenth service.

### Added

* **Console** (`apps/console-ui`, ADR 0014): a backend-for-frontend that holds the internal service token and
  serves a dependency-free page (no bundler, no framework, no CDN) with three views.
  * **Approvals** — the HITL queue, *derived* from the orchestrator's suspended workflows (never a second
    store): CAB gates with the design summary and policy adjustments, the regulatory verdict, the build-vs-buy
    matrix and the tech-debt index of the earlier steps; design reviews with every ungrounded term, where it
    occurs, why, and the closest known term (a prefill writes the suggested replacements into the comment);
    domain assignments with a domain picker per unmapped context, composed into the `<context>=<domain>`
    comment `fleet.assignDomains` parses; filters by kind, risk and text; two-step approve/deny with a
    comment; recent decisions with their evidence. Decisions reach `POST /v1/approvals/:id` as
    `console:<user>` with the new **`console-sso` evidence** type.
  * **Observation** — one on-demand scrape of every service's `/healthz` and `/metrics` (orchestrator,
    `GATEWAY_URL`, every `AGENT_ENDPOINTS` entry) folded into tiles and charts: services up, pending
    approvals, workflows in flight, inference calls, cost, cache and latency per tier (p50/p95 from the
    duration histogram), escalations, cloud requests, circuit breaker, grounding outcomes and issues,
    vocabulary lookups, workflow transitions, gateway intents/approvals/rate limiting/webhooks, kill switch,
    pull requests, dead letters, HTTP errors, and a services table with each process's mode, version, model
    provider and escalation tier. Single-colour bars drawn as inline SVG at the figure's real width, hover
    tooltips, a table view under every chart, status colours only for states (always with an icon and a
    label), light and dark modes both selected, refresh interval and pause.
  * **Workflows** — status tiles that filter, the table, and per workflow the step timeline (outcome,
    duration, retries, time spent suspended), history, step outputs, input and `recover` for RUNNING ones.
  * `GET /api/session`, `GET /api/approvals`, `POST /api/approvals/:id/decision`, `GET /api/decisions`,
    `GET /api/workflows[/:id]`, `POST /api/workflows/:id/recover`, `GET /api/observation`; state-changing
    routes require the `x-requested-with: console` header; an orchestrator outage is `502
    ORCHESTRATOR_UNAVAILABLE`, never an anonymous 500.
* **Identity from the ingress**: `CONSOLE_USER_HEADER` (default `x-forwarded-user`, `x-forwarded-email` as the
  display e-mail), `CONSOLE_TRUST_PROXY_AUTH` (verified `console-sso` evidence only behind the identity-aware
  proxy; otherwise unverified, which a live orchestrator records as a denial), `CONSOLE_PORT` (8083),
  `GATEWAY_URL`. The console warns at start-up when it serves in live mode without the trusted header.
* **Structured suspension**: a workflow suspended on an approval carries `agentId`, `requestedAt` and
  `metadata { kind: 'approval-gate' | 'grounding-review' | 'domain-assignment', subject, … }` in `awaiting`,
  so the console classifies without parsing prose (the context prefix remains the fallback).
* **Static files in the HTTP toolkit**: `createJsonServer({ static })` serves a directory for unmatched GET
  requests (`resolveStaticFile()` refuses path escapes and unknown types; single-page fallback for
  extension-less paths, never under `/api/`).
* **Delivery**: `console` service in Compose (8083); Kustomize namespace `console` with the Deployment
  (2 replicas, PodDisruptionBudget, zone spread), Service, STRICT mTLS, an `AuthorizationPolicy` that makes
  the identity-aware ingress the console's only caller, mesh allow-lists that let the console read workflows,
  deliver decisions, recover and scrape (nothing else), default-deny NetworkPolicies, a ConfigMap and Secret
  template, an `ExternalSecret` (`redbank/agentive/console`) and `CONSOLE_TRUST_PROXY_AUTH=true` in the live
  overlay, the ArgoCD project destination, the `PodMonitor` scraping the console; the Dockerfiles copy
  `apps/<app>/public` into `dist/public` and health-check the console on `CONSOLE_PORT`; CI smoke-runs the
  console (its demo takes a decision against a scripted orchestrator that checks the service token) and
  builds its image; `npm run demo:console`, `npm run start:console`.
* **Tests**: 314 (from 277): queue derivation for every kind, the `<context>=<domain>` comment contract,
  decisions and evidence, identity regimes, same-origin protection, static serving (types, traversal, SPA
  fallback, `/api/*` never), outage mapping, Prometheus parsing, quantile estimation, scraping with down
  targets, folding by target name, step timelines.
* Documentation: ADR 0014, README, HLD, LLD §13 (console) and §14, implementation status, configuration
  reference and `.env.example`, glossary, codex revision 7.1.

### Changed

* `ApprovalEvidenceType` gains `console-sso`; `AwaitingApprovalSchema` gains the optional `agentId`,
  `requestedAt` and `metadata`.
* HTTP figures in the observation view are keyed by the observed target's name, not by the process's own
  `service` label, so the services table and the charts agree.
* Version 2.4.0 everywhere (packages, images, ArgoCD live tag `v2.4.0`).

## 2.3.0 — 2026-09-29

2.2.0 made the fleet real between processes. 2.3.0 is the first *deployable* release: every gap that stood
between the mock fleet and a live pilot is closed (database, corpus retrieval, SDLC ingress, pull requests,
gateway hardening, delivery manifests), and the cognitive core gains hallucination detection, a vocabulary
vector index, multimodal input, engine-aware inference and a local-first cascade.

### Added

* **Database access** (ADR 0011): `DATABASE_URL` opens a pool at start-up through the optional `pg` driver
  (`createSqlExecutor`, `bootstrapAgent({ sqlFactory })`); `npm run db:migrate` applies `data/migrations`
  with checksum tracking (`schema_migrations`) and seeds; migrations `004_domain_glossary.sql` and
  `005_domain_vocabulary_embeddings.sql`.
* **Regulatory corpus retrieval**: `RegulatoryCorpus` port (in-memory seeded with the PCI-DSS/CBUAE rules,
  pgvector adapter); Agent 3 retrieves the relevant rules into the prompt and grounds the verdict's citations
  against the corpus (`references`, `citations` in the TRA).
* **SDLC ingress in serve mode**: Agent 1 receives Jira Cloud webhooks (`POST /v1/webhooks/jira`,
  HMAC-SHA256 `X-Hub-Signature`, `JIRA_WEBHOOK_SECRET`, ADF descriptions flattened); Agent 5 subscribes to the
  CMDB CDC topic in the background (`bootstrapAgent({ background })`, `routes` for extra HTTP routes).
* **Git provider** (ADR 0011): `GitProvider` port with `SimulatedGitProvider` and `GitHubGitProvider` (Git
  Data API: one commit per scaffold, idempotent branch and pull request); `gitops.publishScaffold` opens the
  pull request (`GIT_PROVIDER`, `GIT_API_URL`, `GIT_TOKEN`, `GIT_REPOSITORY`, `GIT_BASE_BRANCH`,
  `GIT_SCAFFOLD_PATH`) and keeps a copy in `GENERATED_DIR`.
* **Gateway hardening**: `GET /openapi.json` (OpenAPI 3.1, DPoP and Slack security schemes, every route
  documented and checked at start-up); token-bucket rate limiting per proof key, Slack channel or source
  address (`GATEWAY_RATE_LIMIT_PER_MINUTE`, `GATEWAY_RATE_LIMIT_BURST`, `GATEWAY_TRUST_PROXY`; `429` with
  `Retry-After`; `HttpError` carries response headers); intent **attachments** (images, text, JSON; MIME
  allow-list, `GATEWAY_MAX_ATTACHMENTS`, `GATEWAY_MAX_ATTACHMENT_BYTES`; text and descriptions pass the
  prompt firewall) forwarded inside the workflow input.
* **Hallucination detection (grounding)**: checks after Zod validation — vocabulary, citations, numeric
  bounds, consistency — feed the self-healing loop; `onFailure: 'report'` hands what persists to a human;
  metrics `grounding_issues_total`, `grounding_outcomes_total`. Agent 2 grounds extraction in the export and
  the split in the inventory; the domain agents ground designs in the request and the language.
* **Ubiquitous language and skills**: per-domain glossary (catalogue, learned, approved-design and human
  terms; in memory or `domain_glossary`), learning and analysis skills (`SKILL_CATALOGUE`), and a stable
  prompt prefill (domain frame → language → skills) placed first for prefix caching; approved designs and
  human-accepted terms feed the language back.
* **Vocabulary vector index and prompt matching** (ADR 0013): every glossary term embedded
  (`InMemoryVocabularyIndex`, `PgVectorVocabularyIndex` with HNSW); hybrid retrieval (distinctiveness-weighted
  lexical matching fused with cosine similarity by reciprocal rank fusion; identifier mode for canonical
  lookups); `VocabularyMatcher.matchPrompt` hands the model the terms a request is about
  (`AskJsonOptions.context`, after the stable prefill); `semanticVocabularyGrounding` corrects near misses
  with the nearest canonical term before a human is involved.
* **HITL extensions**: `HITL_HUMAN_REQUIRED_FROM`; `hitl.reviewGrounding` (approve = terms enter the language,
  deny = design rejected); `fleet.assignDomains` (unmapped bounded contexts assigned by a human with
  `<context>=<domain>` pairs); `onDenied: 'continue'` steps.
* **Error handling**: step retry policy with backoff in the durable runtime, `ActivityExecutionError`
  retryability (4xx final), inference circuit breaker (`LLM_CIRCUIT_BREAKER_*`), dead-letter topic
  (`redbank.deadletter`) for failing event handlers, process-level failure handlers (an unhandled error stops a
  serving worker and marks the run FAILED).
* **Multimodal I/O**: `vision` tier (`VLLM_MODEL_VISION`, `PRICE_PER_1K_VISION`), `askVision()`, image
  content parts in messages; Agent 2 reads attached architecture diagrams before extraction and renders the
  topology as a Mermaid context map; the domain scaffold carries `docs/BOUNDARIES.md` and
  `docs/CONTEXT_MAP.mmd`.
* **Inference engines** (ADR 0012): `INFERENCE_ENGINE` profiles (vLLM strict `json_schema` and priorities,
  SGLang `json_schema`, generic), request `priority` (`interactive` / `batch`), prefix-cache-friendly prompt
  layout, `cached_tokens` reported per call and as `inference_prompt_tokens_total{cached}`.
* **Local-first cascade with optional cloud escalation** (ADR 0013, amends ADR 0002): `cloud` tier served by
  `TieredLlmProvider` only when `CLOUD_LLM_ALLOWED=true` (`CLOUD_LLM_BASE_URL`, `CLOUD_LLM_API_KEY`,
  `CLOUD_LLM_MODEL`, `PRICE_PER_1K_CLOUD`); `askJson()` escalates once with the correction history after the
  local tier has spent its retries; redacted text only, images refused, `inference_escalations_total` and
  `inference_cloud_requests_total`, `escalateTo: false` per call.
* **Delivery**: ArgoCD `AppProject` and `Application`s (`deploy/argocd`, mock automated, live manual from a
  release tag); the live overlay replaces the template Secrets with `ExternalSecret`s (AWS Secrets Manager,
  `me-central-1`) and switches on the GitHub provider and the ingress-aware rate limit. The base manifests
  follow the Kubernetes patterns: memory requests = limits, termination grace periods, the orchestrator as a
  one-replica StatefulSet with its own volume (at most one process against the file store), a
  PodDisruptionBudget and zone/node spread for the gateway.
* **Governance as code**: architecture fitness functions in `tools/e2e/src/fitness.test.ts` (dependency
  rule, single fenced cloud adapter with redaction and no images, cloud tier off by default, every gateway
  route documented in OpenAPI, no live values in secret templates), named in each ADR's **Governance** line.
* **Inference observability and routing**: `inference_request_duration_seconds{tier,engine,outcome}` histogram;
  every request carries `x-redbank-prefix-key` (hash of its stable prefix) for cache-aware routing across
  engine replicas.
* **Tests**: 277 (from 188): git providers against a fake GitHub API, rate limiter, gateway OpenAPI and
  attachments, grounding, vocabulary index and matcher, tiered provider and cascade, webhook and CDC
  ingress, database wiring and process failure handling, Agent 2 vision and context map, domain agent
  prompt matching and semantic grounding.
* Documentation: ADRs 0011–0013 (0002 amended), configuration reference and `.env.example` for every new
  variable, implementation status, HLD/LLD/codex/glossary, migrations and deployment READMEs.

### Changed

* `DATABASE_URL` no longer needs an application-provided `SqlExecutor` (the pool is opened by the bootstrap);
  `createRuntime({ sqlExecutor })` remains for custom composition.
* `ModelTier` gains `vision` and `cloud`; `OpenAiCompatibleLlmProvider` names itself
  `openai-compatible/<engine>` and takes a partial model map (`supportsTier`).
* `ChatMessage.content` may be content parts (text + images); use `messageText()` to read a message.
* `gitops.publishScaffold` returns `pullRequest`, `pullRequestNumber`, `commitSha`, `provider`, `updated` and
  `writtenTo`; the simulated provider writes branch trees as `<dir>/<branch>/` when used standalone.
* The catalogue glossary keeps the hand-written spelling of a term when a profile field repeats it (`PAN`,
  not `pan`).
* `JsonHttpClient` reports `{ message }` error bodies (GitHub and most public APIs) in `RemoteCallError`.
* `.github/workflows/ci.yml` runs on `master` and `main`; TypeScript pinned to `^6.0.2`; Dockerfiles copy
  `tools/`.

### Fixed

* Double stemming in the vocabulary grounding check (`database` → `databa`) and the plural/`-ation`
  normalisation order (`authorisations`).
* `waitForSignal()` listener leak in demo mode; serve-mode shutdown now races the fatal handler.

## 2.2.0 — 2026-09-28

2.1.0 made every mechanism real inside one process. 2.2.0 makes the fleet real *between* processes and adds
the agents that develop software: the gateway starts workflows on the orchestrator, the orchestrator executes
activities on the agents over HTTP, human decisions resume the right workflow, and seven domain developer
agents design and scaffold microservices under their domain's regulatory policy.

### Added

* **Service-to-service transport** (ADR 0008): shared HTTP toolkit (`JsonRouter`, `createJsonServer`,
  `JsonHttpClient`, `ServiceAuth`), the activity contract and `ActivityExecutor` port (local, HTTP, composite),
  `createActivityServer()` and `bootstrapAgent({ activities })` with `AGENT_MODE=serve`; the orchestrator API
  (`/v1/workflows`, signals, recover, `/v1/approvals/:requestId`); the gateway's `OrchestratorClient`
  (intent → workflow `wf-<intentId>`, approvals forwarded by request id, `GET /v1/workflows/:id` public
  projection) and `ApprovalSink` composition. `INTERNAL_SERVICE_TOKEN` (required in live mode),
  `ORCHESTRATOR_URL`, `AGENT_ENDPOINTS`, `AGENT_PORT`, `ORCHESTRATOR_PORT`, `ACTIVITY_TIMEOUT_MS`.
* **Every agent as a worker**: `activities.ts` in agents 1–5 (`agent1.ingest`, `agent2.proposeTopology`,
  `agent3.scanDesign`, `agent4.assess` / `agent4.govern`, `agent5.assessTechDebt`); `GovernorAgent.assess()`
  split from `run()`; Agent 2 tags bounded contexts with their owning domain.
* **Durable runtime**: input contracts per workflow, dynamic activity routing, background execution with
  `idle()`, child workflows (`startChild`, `awaiting: children`, `child-completed` signals gathered with
  revision-conflict retries), `list()` / `findAwaiting()` / `missingActivities()`; `ApprovalNotifier` port
  (log, Slack) for the "ask without waiting" half of HITL; generic `hitl.requestApproval` gate.
* **Workflows**: `Provision_Sovereign_Ledger` v2 runs all five agents (tech debt → build-vs-buy → CAB gate →
  topology → compliance scan → GitOps); `Develop_Domain_Microservice` (design → scan → CAB gate → generate →
  publish); `Develop_Estate` (topology → one child per bounded context → summary).
* **Domain developer agents** (ADR 0009): domain catalogue (`accounts`, `cards`, `payments`, `lending`,
  `customer`, `ledger`, `open-finance`), `apps/domain-agent` with the `ServiceDesign` contract, the
  deterministic domain policy (forbidden fields removed, sensitive fields tokenised/encrypted/hashed, exposure
  and residency enforced, risk classified, adjustments recorded) and the byte-deterministic scaffold generator
  (README, compliance mapping, OpenAPI 3.1, AsyncAPI 3, PostgreSQL migration with protection columns and
  outbox, TypeScript skeleton with FAPI 2.0 DPoP or mesh identity, contract tests, Dockerfile, CI, Kustomize
  with Istio STRICT and default-deny). Generated services compile and pass their tests.
* **Live integrations**: `JamaRestApi`, `JiraRestIssueTracker`, `KafkaRestEventBus`, and the kill-switch
  adapters `IstioIdentityRevoker`, `KubernetesWorkloadController`, `KafkaRestAdminSeverer`,
  `PgVectorMemoryFreezer` (with migration `003_memory_freezes.sql`; the pgvector store refuses writes for frozen
  agents). Configuration blocks `JAMA_*`, `JIRA_*`, `KUBERNETES_*`, `KAFKA_*` validated as wholes.
* **Observability**: dependency-free Prometheus registry served at `GET /metrics` by every service (HTTP,
  inference/cost/cache, activities, workflows, gateway intents and approvals, kill switch).
* **Platform**: Compose runs the whole fleet in serve mode (14 services); Kustomize base and `mock`/`live`
  overlays under `deploy/k8s` (namespaces, ConfigMap/Secret templates, Deployments, orchestrator PVC, Agent 3
  kill-switch RBAC, Istio STRICT and caller allow-lists, default-deny NetworkPolicies, PodMonitor).
* **Tests**: 188 (from 124), including fake-server tests for every live adapter, the HTTP toolkit and activity
  transport over sockets, the orchestrator API, child workflows completing concurrently, domain policy and
  generator determinism, and `tools/e2e` — the whole fleet (gateway, orchestrator, twelve workers) in one
  process over real HTTP: approval → COMPLETED, compliance halt with kill switch, denial, estate fan-out with
  three CAB approvals.
* Documentation: ADRs 0008–0010, `deploy/k8s/README.md`, PoC demos 7–8, HLD/LLD/status/configuration/codex/
  glossary updated.

### Changed

* **Exact-only caching for control decisions** (ADR 0010): `askJson({ cache: 'exact' })`; Agent 3 verdicts and
  domain designs are never reused for a similar prompt. Found while wiring the fleet end to end.
* Entry points moved from `index.ts` to `main.ts` in every app (`index.ts` is now a side-effect-free barrel);
  `npm run demo:*`, `start:*`, the Dockerfiles, Compose and CI point at `main.js`. `GATEWAY_KEEP_ALIVE` is a
  legacy alias of `AGENT_MODE=serve`.
* Container images default to `AGENT_MODE=serve` and expose 8080/8081/8082 with a health check per app.
* `createRuntime()` exposes `serviceToken`, `notifier`, `sql` and `fetchImpl`; live mode without
  `INTERNAL_SERVICE_TOKEN` (or, for the gateway, `ORCHESTRATOR_URL`) is a configuration error.
* Orchestrator standalone demo now also runs the estate fan-out; stand-ins exist for every agent, including
  the domain agents, so the orchestrator can be tried alone in mock mode.

### Removed

* The orchestrator's private `ActivityResult`/`Activity` types (now the shared contract in
  `@redbank/shared-core`); `Provision_Sovereign_Ledger` v1's scripted step names.

## 2.1.0 — 2026-09-28

The 2.0.0 tree was a scripted demonstration: every external boundary was a `console.log`, the model client
answered from keyword matches, and the mechanisms the documentation is built around (Zod validation of model
output, the self-healing loop, semantic caching, DPoP, signed approvals) were described but not implemented.
2.1.0 turns the same architecture into a testable reference implementation and realigns the documentation.

### Added

* `@redbank/shared-core`: hexagonal core — ports (`LlmProvider`, `EmbeddingProvider`, `SemanticCacheStore`,
  `ApprovalGateway`, `EventBus`, `IntentDispatcher`), mock and live adapters (scripted LLM, OpenAI-compatible
  vLLM client over `fetch`, hashing and OpenAI-compatible embeddings, in-memory and pgvector cache stores,
  auto-approve / registry / Slack approval gateways, in-memory event bus), `CognitiveClient` with real Zod
  contracts and error-amending retries, `SemanticCache` (SHA-256 exact match + cosine similarity per
  namespace), `CostLedger`, `HitlManager` with a risk policy, Zod-validated configuration (`loadConfig`),
  `createRuntime()` composition root and `bootstrapAgent()`.
* `@redbank/security-lib`: Luhn/mod-97 validated PII sanitiser (PAN, IBAN, Emirates ID, e-mail) with audit
  findings; `HeuristicPromptGuard`, `LlmPromptGuard` (Llama Guard protocol) and `CompositePromptGuard`;
  RFC 9449 DPoP proof creation and verification with replay protection (ES256/ES384/RS256/PS256/EdDSA, `node:crypto`
  only); `KillSwitch` over `IdentityRevoker` / `WorkloadController` / `EventSeverer` / `MemoryFreezer` ports with
  simulated and explicitly-unconfigured adapters and an incident report.
* `agent-gateway`: real `node:http` server — `GET /healthz`, `POST /v1/intents` (DPoP + prompt guard +
  dispatch), `POST /v1/approvals/:id` (Slack HMAC-signed interactions or DPoP-authenticated manual decisions).
* `temporal-orchestrator`: `DurableWorkflowRuntime` (start / suspend / signal / resume, file-backed or in-memory
  state store) and the `Provision_Sovereign_Ledger` workflow; the demo proves resumption from a fresh process.
* Agents 1–5 rebuilt on the core: typed input/output contracts, pure `Agent` classes with injected dependencies,
  explicit mock fixtures, audit events, tests; business rules kept and made structural (TRA rules table,
  deterministic CDE-bypass detection, ARB decision weights, TDI scoring).
* 124 tests (Node's built-in runner) including a fake OpenAI-compatible server exercising the recovery loop
  end to end, DPoP round-trips with generated keys, Slack signature verification, restart/resume, concurrent
  signals, key allow-listing and ReDoS regression checks.
* Hardening from the pre-release review: gateway key allow-list (`GATEWAY_ALLOWED_JKTS`) and approver identity
  derived from the verified channel; approvals always authenticated and checked before any pending-state
  lookup; unverified approvals converted into denials in live mode; contract-hashed cache namespaces with TTL
  and safe stale-hit eviction; cache outages degrade to misses; ReDoS-safe guard and sanitiser patterns;
  DPoP replay window closed at its edge; workflow revision compare-and-set, duplicate-id refusal and
  crash recovery; Slack mrkdwn escaping; bounded ledger memory.
* Repo mechanics: TypeScript project references (`tsc -b`), root `tsconfig.json`, `package.json` for every
  workspace, multi-stage monorepo `Dockerfile` (+ per-app copies), `docker-compose.yml`, GitHub Actions CI,
  `.env.example`, `.gitignore`, `.nvmrc`, pgvector migrations and regulatory seed data.
* Documentation: `IMPLEMENTATION_STATUS.md`, `CONFIGURATION.md`, `GLOSSARY.md`, ADRs, `docs/README.md`,
  Mermaid diagram sources with a render script; HLD/LLD/Codex rewritten against the code.

### Changed

* `vLLMClient` → `CognitiveClient` (`askJson` / `askSlm` / `askLlm` take a Zod schema); `SecuritySLM` →
  `PromptGuard`; `KafkaManager` → `EventBus` port (Kafka adapter pending); `verifyDpopSignature()` (always
  `true`) → `verifyDpopProof()`.
* Semantic cache keys: base64 prefix of the prompt (collisions) → namespace-scoped SHA-256 plus embeddings.
* Llama Guard is now only the safety classifier (`guard` tier); a general 8B instruct model serves the `slm` tier.
* Node.js baseline raised to 22 (Node 20 is end-of-life); container images use `node:22-slim`, run as a
  non-root user and build from the repository root so that workspace dependencies resolve.
* Decks and presales documents corrected where they described mechanics that did not exist (Express, Winston,
  "mocks if offline", 3-step kill switch); unverifiable figures are marked as targets to be measured.

### Removed

* `packages/shared-core/src/{llm_client,semantic_cache,hitl_manager,kafka_client}.ts` and
  `packages/security-lib/src/security_slm.ts` (superseded by the modules above); the unused `kafkajs` dependency.
* `docs/*.puml` are superseded by `docs/diagrams/*.mmd` (Mermaid renders on GitHub without a Java toolchain).
