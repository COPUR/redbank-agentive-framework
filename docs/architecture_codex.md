# RedBank Agentive-Architecture-Framework

## Architecture Master Codex — document revision 7.1 (software 2.4.0)

**Classification:** RESTRICTED / INTERNAL ONLY
**Purpose:** Master inventory of the monorepo: every workspace, its modules and what they are for. The Codex is
the index; [HLD.md](HLD.md) explains the *why*, [LLD.md](LLD.md) the *how*, and
[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) the *how far*.

---

### 1. Root workspace

| File | Role |
| :-- | :-- |
| `package.json` | npm workspaces (`packages/*`, `apps/*`, `tools/*`), scripts (`build` = `tsc -b`, `test` incl. `tools/e2e`, `demo:agents`, `demo:domains`, `demo:console`, `start:*`, `docs:diagrams`, `db:migrate`), Node ≥ 22, dev dependencies (`typescript ^6.0.2`, `@types/node ^22`, `tsx`); `pg` is an optional dependency of shared-core for live mode. |
| `tsconfig.base.json` / `tsconfig.json` | Shared compiler options (ES2022, `Node16` modules, strict, composite, `types: ["node"]`) and the project-reference graph that orders the build. |
| `Dockerfile`, `.dockerignore`, `docker-compose.yml` | Multi-stage monorepo image (`--build-arg APP=…`, serve mode) and local orchestration of the whole fleet (gateway, orchestrator, console, 5 governance + 7 domain workers; `infra` profile for pgvector). |
| `.github/workflows/ci.yml` | Build, test, smoke-run every app in mock mode, build the gateway and console images. |
| `.env.example`, `.nvmrc`, `.gitignore`, `CHANGELOG.md` | Configuration template, Node version, ignores, release notes. |

### 2. Shared libraries (`packages/`)

#### `@redbank/shared-core` — cognitive core

| Area | Modules | Responsibility |
| :-- | :-- | :-- |
| Foundation | `logger.ts`, `errors.ts`, `config.ts` | Redaction-aware structured logging; typed errors with stable codes; Zod-validated environment configuration (`loadConfig`, `mockConfig`). |
| Ports | `ports/llm.ts`, `ports/embeddings.ts`, `ports/cache.ts`, `ports/approval.ts`, `ports/events.ts`, `ports/intents.ts`, `ports/activities.ts`, `ports/notifications.ts`, `ports/regulatory.ts`, `ports/git.ts` | Interfaces the core needs from the outside world: inference (tiers `guard`/`slm`/`llm`/`vision`/`cloud`, content parts, priorities, `supportsTier`), embeddings, cache store, approvals (+ wire schemas), event bus (with the `Topics` catalogue and dead letters), intent dispatch (+ attachment contract), activities (`ActivityResult`, `ActivityExecutor`, `ActivityRegistry`, local/composite executors), approval notification, the regulatory corpus, source control (`GitProvider`, `PullRequestSpec`). |
| Adapters: inference | `adapters/llm/scripted_llm.ts`, `adapters/llm/openai_compatible.ts`, `adapters/llm/tiered_provider.ts` | Deterministic fixtures with failure scripts (mock mode, tests); vLLM / SGLang / OpenAI-compatible chat completions over `fetch` with engine profiles, circuit breaker and prefix-cache accounting; local-first composition with the fenced `cloud` tier (redaction, no images, metering). |
| Adapters: embeddings | `adapters/embeddings/hashing_embeddings.ts`, `adapters/embeddings/openai_compatible_embeddings.ts` | Offline lexical embeddings; `/v1/embeddings` client. |
| Adapters: cache and SQL | `adapters/cache/in_memory_cache_store.ts`, `adapters/cache/pgvector_cache_store.ts`, `adapters/sql/pg_executor.ts`, `adapters/sql/migrations.ts` | Process-local store; PostgreSQL + pgvector through a `SqlExecutor` (DDL in `data/migrations/001_semantic_cache.sql`); the optional `pg` pool behind `DATABASE_URL`; the checksum-tracked migration runner. |
| Adapters: knowledge | `adapters/regulatory/in_memory_corpus.ts`, `adapters/regulatory/pgvector_corpus.ts`, `adapters/git/simulated_provider.ts`, `adapters/git/github_provider.ts` | Regulatory rules with embeddings (seeded in memory, pgvector in live mode); pull requests recorded (simulated) or opened through the GitHub Git Data + Pulls API. |
| Adapters: approvals | `adapters/approval/pending_approvals.ts`, `auto_approve.ts`, `registry_gateway.ts`, `slack.ts` | Pending-decision registry; mock auto-approval; wait-for-callback gateway; Slack webhook + HMAC signature verification + interaction parsing. |
| Adapters: events | `adapters/events/in_memory_bus.ts`, `adapters/events/kafka_rest_bus.ts` | Process-local bus with history; Kafka REST proxy bus (publish, polled consumer instances); both dead-letter events whose handler throws. |
| Adapters: notifications | `adapters/notifications/log_notifier.ts`, `slack_notifier.ts` | "A human is needed" without waiting: log, or Slack Block Kit with the callback hint. |
| HTTP toolkit | `http/server.ts`, `http/client.ts`, `http/rate_limit.ts`, `http/service_auth.ts`, `http/activity_server.ts`, `http/activity_client.ts`, `http/errors.ts` | Router and JSON server (bounded bodies, Zod bodies, uniform errors with headers, `/metrics`), JSON client with retries, token-bucket rate limiter, service-token auth, activity server (+ extra routes) and HTTP activity invoker (retryability mapping). |
| Cognitive | `cognitive/cognitive_client.ts`, `grounding.ts`, `semantic_cache.ts`, `cost_ledger.ts`, `hitl_manager.ts`, `prompting.ts` | `askJson`/`askSlm`/`askLlm`/`askVision` with Zod contracts, grounding checks, self-healing retries and the local-first cascade; hallucination detection (vocabulary, semantic vocabulary, citations, bounds, consistency); namespaced semantic cache; FinOps ledger; HITL policy (`humanRequiredFrom`) and gateway delegation; prefill-first prompt construction and error amendment. |
| Knowledge | `knowledge/ubiquitous_language.ts`, `sql_language.ts`, `skills.ts`, `prefill.ts`, `vocabulary_index.ts`, `pgvector_vocabulary_index.ts`, `prompt_matching.ts` | Per-domain glossary (catalogue, learned, approved-design, human terms; in memory or `domain_glossary`); learning and analysis skills; the stable prompt prefill; the vocabulary vector index (hybrid lexical + cosine retrieval, RRF) and the `VocabularyMatcher` (relevant vocabulary per request, nearest canonical term). |
| Schemas | `schema/json_schema.ts`, `schema/domain.ts`, `schema/domains.ts` | Zod → JSON Schema conversion; shared contracts (`RiskLevel`, `OrdinalScore`, `TechRadarRing`, `Account`, `CardAuthorization`, `AgentRunSummary`); the domain catalogue (seven domain profiles, keyword mapping). |
| Observability | `metrics.ts` | Dependency-free Prometheus registry; built-in instrumentation for HTTP, inference/cost/cache, activities. |
| Utilities | `util/file_map.ts`, `cli/migrate.ts` | Safe writer for generated file sets; the `db:migrate` command. |
| Composition | `runtime.ts`, `bootstrap.ts`, `index.ts` | `createRuntime()` (adapter selection per mode, service token, notifier, language, vocabulary, corpus, tiered provider), `bootstrapAgent()` (demo or serve lifecycle, database pool, extra routes, background consumers, process failure handlers), public API. |

#### `@redbank/security-lib` — Zero-Trust guards

| Module | Responsibility |
| :-- | :-- |
| `sanitizer.ts` | `Sanitizer.redact/maskPii/maskObject`; PAN (Luhn), IBAN (mod-97), Emirates ID, e-mail; audit findings. |
| `prompt_guard.ts` | `HeuristicPromptGuard` (deterministic rules), `LlmPromptGuard` (Llama Guard protocol on the `guard` tier), `CompositePromptGuard`. |
| `dpop.ts` | RFC 9449 proof verification and creation, RFC 7638 thumbprints, `InMemoryReplayCache`. |
| `kill_switch.ts` | `KillSwitch` orchestration over `IdentityRevoker`, `WorkloadController`, `EventSeverer`, `MemoryFreezer`; simulated and unconfigured adapters; incident report; metrics. |
| `kill_switch_adapters.ts` | Live adapters: `IstioIdentityRevoker` (DENY `AuthorizationPolicy`), `KubernetesWorkloadController` (`scale` subresource), `KafkaRestAdminSeverer` (ACLs, consumer groups), `PgVectorMemoryFreezer` (`memory_freezes`). |
| `index.ts` | `createSecurityRuntime()` layered on a shared-core `Runtime`; selects live adapters from the configured integrations. |

### 3. Applications (`apps/`)

Deployable workspaces; each has `package.json`, `tsconfig.json` (references to the packages), `Dockerfile`
and `src/`. Agents share one shape: `schemas.ts` (contracts), `agent.ts` (logic with injected dependencies),
`activities.ts` (the work as namespaced activities), `fixtures.ts` (mock rules and demo input), `main.ts`
(composition root via `bootstrapAgent`: demo or serve mode), `index.ts` (side-effect-free barrel),
business-rule modules and tests.

| Application | Domain | Responsibility and integrations |
| :-- | :-- | :-- |
| `agent-gateway` | Edge | `node:http` ingress on the shared toolkit: `GET /healthz`, `GET /metrics`, `GET /openapi.json`, `POST /v1/intents` (DPoP → allow-list → rate limit → attachments → prompt guard → `OrchestratorClient`), `GET /v1/workflows/:id` (public projection), `POST /v1/approvals/:id` (Slack-signed or DPoP-authenticated decisions → `ApprovalSink`: registry, then orchestrator). `openapi.ts` holds the document. Self-demo in mock demo mode. |
| `temporal-orchestrator` | Orchestration | `DurableWorkflowRuntime` (start / suspend / signal / resume / recover, child workflows, background runs, step retry policy) over `FileStateStore` or `InMemoryStateStore`; API (`server.ts`); local activities (HITL gates, grounding review, domain assignment, GitOps deploy, scaffold pull requests through the `GitProvider`, fleet fan-out); workflows `Provision_Sovereign_Ledger`, `Develop_Domain_Microservice`, `Develop_Estate` (attachments forwarded to Agent 2); activities executed on workers through `HttpActivityInvoker`. Temporal.io is the target runtime. |
| `domain-agent` | Domain engineering | One worker per `REDBANK_DOMAIN`: `ServiceRequest` → PII masking → learning skill (glossary) → analysis skill (boundaries) → vocabulary matched from the vector index → `ServiceDesign` (LLM, exact-only cache, semantic grounding; unknowns to a human) → `applyDomainPolicy` → `ScaffoldGenerator` → files + manifest (incl. `BOUNDARIES.md`, `CONTEXT_MAP.mmd`); approved designs and accepted terms feed the glossary; activities `<domain>.designService` / `generateService` / `developService`. |
| `agent1-ingestion` | Business | Jira PRD (activity or signed webhook `POST /v1/webhooks/jira`) → PII masking → `DomainInference` (LLM) → `JamaConnector` (`JamaApi` port: `JamaRestApi` in live mode, simulated otherwise) → RTM; activity `agent1.ingest`. |
| `agent2-topographer` | Data | Attached diagrams → `DiagramReading` (vision) → CMDB export → `TopologyExtraction` (SLM, grounded) → `TopologySplit` (LLM, grounded, contexts tagged with their domain) → `SchemaGenerator` DDL per bounded context + `renderContextMap` (Mermaid); activity `agent2.proposeTopology`. |
| `agent3-scoper` | Compliance | LLD → deterministic rules + corpus retrieval + `ComplianceVerdict` (LLM, exact-only cache, citations grounded) → `TraGenerator` (TRA catalogue, references) → pipeline halt, incident event, `KillSwitch` on CRITICAL (live adapters when configured); activity `agent3.scanDesign`. |
| `agent4-governor` | Governance | Initiative → `BuildAssessment` (LLM) → `StrategicDecisionHelper` (ARB weights) → `assess()` for the orchestrator's durable CAB gate, `run()` with `HitlManager` in-process; activities `agent4.assess`, `agent4.govern`. |
| `agent5-dora` | Technology | CMDB CDC event (activity or the `redbank.cmdb.cdc` topic in serve mode) → `TechRadarAssessment` (LLM) → `DebtCalculator` (TDI, Tech Radar) → `IssueTracker` epic (`JiraRestIssueTracker` in live mode, simulated otherwise); activity `agent5.assessTechDebt`. |
| `console-ui` | People | The human console (ADR 0014): `approvals.ts` derives the HITL queue from the orchestrator's suspended workflows and shapes the evidence per kind (CAB gate, design review, domain assignment); `metrics.ts` scrapes every service's `/healthz` and `/metrics` and folds them into the observation figures; `orchestrator.ts` is the service-token client; `identity.ts` reads the ingress proxy's user header; `server.ts` is the backend-for-frontend (`/api/session`, `/api/approvals[/:id/decision]`, `/api/decisions`, `/api/workflows[/:id[/recover]]`, `/api/observation`) and serves `public/` (dependency-free `index.html`, `styles.css`, `app.js`: Approvals, Observation and Workflows views). Self-demo takes a decision against a scripted orchestrator. |
| `storyboard-ui` | Communication | Static executive portal; `npm run start:portal`. Not a service. |

### 4. Data (`data/`)

| File | Role |
| :-- | :-- |
| `migrations/001_semantic_cache.sql` | pgvector-backed semantic cache table and HNSW index (matches `PgVectorCacheStore.ddl()`). |
| `migrations/002_regulatory_corpus.sql` | Retrievable regulatory rules with embeddings, mapped to Agent 3 violation codes. |
| `migrations/003_memory_freezes.sql` | Agents whose memory the kill switch froze; the pgvector store refuses their writes. |
| `migrations/004_domain_glossary.sql` | Ubiquitous language per domain (`SqlUbiquitousLanguage`). |
| `migrations/005_domain_vocabulary_embeddings.sql` | Embedded glossary terms with an HNSW cosine index (`PgVectorVocabularyIndex`). |
| `seed_regulations.sql` | Seed rows for PCI-DSS v4 and CBUAE references used in TRA reports. |
| `migrations/README.md` | How and in which order to apply (`npm run db:migrate`). |

### 5. Documentation (`docs/`)

`HLD.md`, `LLD.md`, `IMPLEMENTATION_STATUS.md`, `CONFIGURATION.md`, `GLOSSARY.md`, `adr/` (decision records),
`diagrams/*.mmd` (Mermaid sources) with `render.sh` producing the `*.svg` files used by the documents and the
portal, plus the board decks (`presentation_ARB.md`, `presentation_CAB.md`) and presales material
(`presales_PoC.md`, `presales_RFP.md`). The 2.0.0 PlantUML sources (`*.puml`) were superseded by the Mermaid
sources and have been removed (ADR 0007).

### 5a. Platform (`deploy/`, `tools/`)

| Path | Role |
| :-- | :-- |
| `deploy/k8s/base` | Kustomize base: namespaces (`gateway`, `orchestration`, `agents`, `console`), ConfigMap/Secret templates, Deployments and Services for the gateway and the console (PodDisruptionBudgets, zone/node spread; the console reachable only from the identity-aware ingress) and the twelve workers, the orchestrator as a one-replica StatefulSet with its own volume, Agent 3 kill-switch RBAC, Istio STRICT + caller allow-lists, default-deny NetworkPolicies, Prometheus `PodMonitor`. |
| `deploy/k8s/overlays/{mock,live}` | Mode overlays: ConfigMap patches and replica counts; the live overlay deletes the template Secrets and adds `ExternalSecret`s (AWS Secrets Manager, `me-central-1`), the engine and embedding settings, the GitHub provider, the ingress-aware rate limit, `CLOUD_LLM_ALLOWED=false` and `CONSOLE_TRUST_PROXY_AUTH=true`. |
| `deploy/argocd` | `AppProject` and the `mock` (automated) and `live` (manual, release tag) `Application`s. |
| `tools/e2e` | End-to-end workspace: the whole fleet in one process over real sockets, plus the architecture fitness functions; run by `npm test`. |

### 6. Conventions

* Ports are small interfaces; adapters are the only place that knows about a vendor. Mock adapters must
  behave like the real ones at the contract level and must label their evidence as unverified.
* Models return data; code makes decisions. Business rules live in named modules with characterisation tests.
* PII never reaches a prompt or a log line; fixtures deliberately contain test PII to prove it.
* Every run ends with an audit event and a FinOps summary.
