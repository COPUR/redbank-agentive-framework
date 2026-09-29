# Changelog

All notable changes to this repository. Versions follow the root `package.json`.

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
