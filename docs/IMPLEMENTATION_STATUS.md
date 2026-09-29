# Implementation status

**Purpose.** The HLD and the decks describe the target architecture. This document says, capability by
capability, what the code in this repository does *today*, in which mode, and what is still missing. It is
the document to read before quoting any capability to a client or a review board. Keep it in sync with the
code: every row names the module that implements it.

Modes: **mock** = `REDBANK_MODE=mock` (default; fully offline, in-process adapters); **live** =
`REDBANK_MODE=live` (real integrations where an adapter exists). Process modes: **demo** = `AGENT_MODE=demo`
(run a self-contained scenario and exit); **serve** = `AGENT_MODE=serve` (long-running service or activity
worker). See [CONFIGURATION.md](CONFIGURATION.md).

Legend: ✅ implemented and tested · 🟡 implemented with a documented limitation · 🔲 target only (no code, or an
explicit placeholder that reports itself as unconfigured).

## Cognitive core (`@redbank/shared-core`)

| Capability | Documented target | Today | Module | Gap / next step |
| :-- | :-- | :-- | :-- | :-- |
| Deterministic Sandwich: model returns only Zod-validated JSON | Yes | ✅ `askJson()` carries the JSON Schema of the Zod contract in the system prompt, parses, validates, and only returns validated objects | `cognitive/cognitive_client.ts`, `schema/json_schema.ts` | — |
| Self-healing loop: rejected output + validator issues fed back, bounded retries | Yes | ✅ Malformed JSON and schema violations append an assistant turn (rejected output) and a user turn (issues) before retrying; `LLM_MAX_RETRIES` bounds it; transport errors retry with backoff | `cognitive/cognitive_client.ts`, `cognitive/prompting.ts` | — |
| Compute-aware routing (guard / SLM / LLM tiers) | Yes | ✅ Callers choose `askSlm` / `askLlm`; the provider maps tiers to model ids from configuration | `ports/llm.ts`, `adapters/llm/openai_compatible.ts` | Automatic tier selection by task complexity is not implemented (callers decide) |
| Inference client for vLLM | Yes | ✅ OpenAI-compatible `/chat/completions` over `fetch`, timeouts, `response_format` (`json_object` / `json_schema`), usage-based costs | `adapters/llm/openai_compatible.ts` | Streaming responses; vLLM-specific `guided_json` (uses standard `response_format`) |
| Semantic cache | pgvector | ✅ Exact SHA-256 match, then cosine similarity within `${agent}:${schema}:${tier}:${contractHash}` namespaces; entries expire after `SEMANTIC_CACHE_TTL_MS`; cached objects are re-validated and stale ones evicted; a cache outage degrades to a miss. **`cache: 'exact'`** restricts a contract to identical-prompt reuse: compliance verdicts and service designs never reuse an answer for a *similar* input ([ADR 0010](adr/0010-exact-only-cache-for-control-decisions.md)) | `cognitive/semantic_cache.ts`, `cognitive/cognitive_client.ts` | — |
| Semantic cache store: pgvector | Yes | 🟡 SQL adapter (`<=>` cosine, HNSW index, upsert) tested against a fake executor; refuses writes for agents frozen by the kill switch (`memory_freezes`); requires the application to inject a `SqlExecutor` (e.g. `pg.Pool#query`) — no DB driver is bundled | `adapters/cache/pgvector_cache_store.ts`, `data/migrations/001_semantic_cache.sql`, `003_memory_freezes.sql` | Wire a real `pg` pool in the deployment; integration test against PostgreSQL |
| Embeddings | Embedding model on the inference endpoint | 🟡 `/v1/embeddings` adapter for live mode; deterministic lexical hashing embeddings for mock mode and as fallback | `adapters/embeddings/*` | Hashing embeddings capture lexical overlap only; configure `VLLM_MODEL_EMBEDDING` in live mode |
| FinOps cost attribution per agent and tier | Yes | ✅ `CostLedger` prices every call (server-reported usage in live mode, estimates in mock mode), records savings on cache hits, and exports `inference_*` / `semantic_cache_*` Prometheus counters | `cognitive/cost_ledger.ts`, `metrics.ts` | — |
| Human-in-the-loop manager with risk policy | Yes | ✅ `HitlManager` approves below the threshold by policy, otherwise asks the configured gateway; decisions carry evidence (`mock` / `policy` / `slack-signature` / `manual-callback`, verified or not). In live mode an approval with unverified evidence is converted into a denial; the orchestrator rejects such signals outright | `cognitive/hitl_manager.ts`, `apps/temporal-orchestrator/src/runtime.ts` | — |
| Approval notification (ask without waiting) | Slack | ✅ `ApprovalNotifier` port: `LogApprovalNotifier` (mock/dev) and `SlackApprovalNotifier` (Block Kit message with the callback hint); used by durable workflows, which cannot block on an answer | `ports/notifications.ts`, `adapters/notifications/*` | Slack app manifest / interactivity URL setup guide |
| Approval gateway: Slack | Signed Slack approvals | ✅ Block Kit message via incoming webhook; decision delivered through the agent gateway after HMAC signature verification | `adapters/approval/slack.ts`, `apps/agent-gateway` | — |
| Approval gateway: safe default in live mode | — | ✅ Without Slack, live mode waits for a DPoP-authenticated callback and times out (`HITL_DECISION_TIMEOUT_MS`); it never auto-approves | `adapters/approval/registry_gateway.ts` | — |
| Service-to-service authentication | SPIFFE / mTLS | 🟡 Shared internal service token (`INTERNAL_SERVICE_TOKEN`, constant-time compare, required in live mode, development default in mock mode) on every internal route; inside the mesh Istio STRICT mTLS adds workload identity ([ADR 0008](adr/0008-interim-http-transport-and-service-auth.md)) | `http/service_auth.ts`, `deploy/k8s/base/mesh.yaml` | Replace the token with SPIFFE identity checks once the mesh is the only path |
| Activity transport (orchestrator ↔ agents) | Temporal workers | 🟡 `ActivityExecutor` port: `LocalActivityExecutor` (in-process), `HttpActivityInvoker` (`POST /v1/activities/:name` on the agents' activity servers, namespaced by agent, retried with backoff) and `CompositeActivityExecutor`; `createActivityServer()` exposes any agent's activities; `bootstrapAgent({ activities })` serves them with `AGENT_MODE=serve` | `ports/activities.ts`, `http/activity_server.ts`, `http/activity_client.ts`, `bootstrap.ts` | Temporal workers replace the HTTP invoker; the activity contract stays |
| HTTP toolkit | — | ✅ `JsonRouter` / `createJsonServer` (bounded bodies, Zod-validated JSON, uniform error bodies, request ids, `/metrics`), `JsonHttpClient` (retries, typed responses, `RemoteCallError`) | `http/*` | — |
| Event backbone | AWS MSK (Kafka) | 🟡 `KafkaRestEventBus` (Kafka REST proxy: `POST /topics/{topic}`, polled consumer instances) selected in live mode by `KAFKA_REST_URL`; in-memory bus otherwise | `adapters/events/kafka_rest_bus.ts` | Native Kafka client with IAM auth; schema registry; topic ACL bootstrap |
| Domain catalogue | — | ✅ Seven core-banking domains (`accounts`, `cards`, `payments`, `lending`, `customer`, `ledger`, `open-finance`) with BIAN service domains, PCI scope, regulations, sensitive/forbidden fields and a deterministic keyword mapping from bounded-context names | `schema/domains.ts` | Keep in step with the bank's actual domain map |
| Configuration | — | ✅ Zod-validated environment loading with defaults, cross-field checks for integrations, and clear errors | `config.ts` | — |
| Structured logging with PII redaction | "Centralised logging with PII masked" | ✅ `ConsoleLogger` (text or JSON) applies an injected redactor to every line; agents wire `Sanitizer.maskPii` | `logger.ts` | Ship to Datadog/Splunk via the JSON format |
| Metrics | Datadog | ✅ Dependency-free Prometheus registry (counters, gauges, histograms, text exposition) served by every service at `GET /metrics`: HTTP, inference/cost/cache, activities, workflows, gateway intents and approvals, kill switch | `metrics.ts` | Traces (OpenTelemetry) |

## Security (`@redbank/security-lib`)

| Capability | Documented target | Today | Module | Gap / next step |
| :-- | :-- | :-- | :-- | :-- |
| PII masking before prompts and logs | PAN, e-mail | ✅ PAN (Luhn-validated, plus 4-4-4-4 formatted numbers), IBAN (mod-97), Emirates ID, e-mail; findings reported for audit; deep object masking | `sanitizer.ts` | Phone numbers and names intentionally not masked (false-positive rate); consider an NER-based detector |
| Prompt firewall (streaming DLP) | Llama Guard 8B at the gateway | ✅ Deterministic heuristics (injection, exfiltration, jailbreak, XSS, encoded payloads; ReDoS-safe, format characters stripped) always on; Llama Guard classifier adapter on the `guard` tier in live mode; composite runs cheapest first and fails closed on unparseable output | `prompt_guard.ts` | Tune the Llama Guard policy to the bank's taxonomy; per-tenant allow-lists |
| DPoP proof-of-possession (RFC 9449) | "DPoP" | ✅ Verification: `typ`, algorithm allow-list, `htm`/`htu` binding, freshness window, `jti` replay cache (kept one second past the window), signature check, RFC 7638 thumbprints; `ath`/`nonce` are supported by the library but not yet used by the gateway. **Authorisation** is a separate step: the thumbprint must be in `GATEWAY_ALLOWED_JKTS` (DPoP alone proves possession of a key, not who holds it) | `dpop.ts`, `apps/agent-gateway/src/server.ts` | Replay cache is in-memory (per pod) — use a shared store behind multiple replicas; bind proofs to IdP-issued access tokens (`ath`) once the identity platform is integrated |
| Kill switch: identity revocation (Istio/SPIFFE) | Yes | 🟡 `IstioIdentityRevoker`: creates or updates a mesh-wide `AuthorizationPolicy` DENY for the SPIFFE principal through the Kubernetes API (`KUBERNETES_API_URL` + service-account token); simulated in mock mode; `skipped` when unconfigured | `kill_switch_adapters.ts` | SPIRE entry deletion in addition to the deny policy; rehearse in a non-production namespace before arming |
| Kill switch: scale workload to zero (Kubernetes) | Yes | 🟡 `KubernetesWorkloadController`: merge-patch on the `deployments/scale` subresource, verifies the reported replica count; RBAC in `deploy/k8s/base/agent3-rbac.yaml` | `kill_switch_adapters.ts` | Custom CA for the API server is taken from `NODE_EXTRA_CA_CERTS` |
| Kill switch: sever event connections (Kafka) | Yes | 🟡 `KafkaRestAdminSeverer`: deletes the principal's ACLs and its consumer groups through the Kafka REST admin API (`KAFKA_REST_URL` + `KAFKA_CLUSTER_ID`) | `kill_switch_adapters.ts` | MSK IAM policy revocation as a second lever |
| Kill switch: freeze vector memory | Yes | 🟡 `PgVectorMemoryFreezer`: records the agent in `memory_freezes`; the pgvector store refuses further writes for that agent (reads stay available for audit); needs the injected `SqlExecutor` | `kill_switch_adapters.ts`, `adapters/cache/pgvector_cache_store.ts` | — |
| Kill switch orchestration and evidence | — | ✅ Runs every step even after a failure, produces an incident report (`neutralised` only when identity + scale succeeded), publishes to the incident topic, exports `killswitch_*` metrics | `kill_switch.ts` | — |

## Applications

| Capability | Documented target | Today | Module | Gap / next step |
| :-- | :-- | :-- | :-- | :-- |
| Agent gateway (HTTP ingress) | "Express.js gateway" | ✅ `node:http` on the shared toolkit: `/healthz`, `/metrics`, `POST /v1/intents` (DPoP → key allow-list → prompt guard → dispatch), `GET /v1/workflows/:id` (DPoP-authenticated public projection of a workflow: no step outputs), `POST /v1/approvals/:id` (Slack-signed, or DPoP-authenticated from an allow-listed key; the approver identity comes from the verified channel, never from the body; authentication precedes any pending-state lookup) | `apps/agent-gateway/src/server.ts` | TLS termination is left to the mesh/ingress; rate limiting; OpenAPI document |
| Intent dispatch to the orchestrator | Yes | ✅ `OrchestratorClient` (HTTP, service token): an intent starts the workflow of the same name with id `wf-<intentId>` (a retried submission cannot start a second instance); client-side rejections (unknown workflow, invalid input) surface as `409 NOT_ACCEPTED` with the reason; approvals are forwarded to the waiting workflow by request id (`CompositeApprovalSink`: in-process registry first, then the orchestrator). Live mode requires `ORCHESTRATOR_URL` | `apps/agent-gateway/src/orchestrator_client.ts`, `approval_sinks.ts` | Kafka-based dispatch as an alternative path |
| Orchestrator API | Temporal front end | ✅ `POST /v1/workflows` (start; answers once the start is persisted, or with `wait: true`), `GET /v1/workflows[/:id]`, `POST /v1/workflows/:id/signals`, `POST /v1/workflows/:id/recover`, `POST /v1/approvals/:requestId`; every `/v1` route needs the service token; long steps run in the background so callbacks such as Slack's three-second window stay safe | `apps/temporal-orchestrator/src/server.ts` | Temporal's own gRPC front end |
| Durable workflows with HITL suspension | Temporal.io | 🟡 `DurableWorkflowRuntime`: deterministic steps, input contracts (Zod), dynamic activity routing, activities through an `ActivityExecutor`, suspend on approval, persist after every transition with optimistic concurrency (revision compare-and-set), `recover()` for workflows left RUNNING by a crash, resume from a new process, background execution with `idle()` for graceful shutdown | `apps/temporal-orchestrator/src/runtime.ts` | Replace with the Temporal SDK (workflow = definition, activity = agent worker, signal = approval); the file store's compare-and-set is single-node only |
| Child workflows | Temporal child workflows | ✅ A step may start child instances (`parent` recorded on the child) and suspend on `awaiting: { type: 'children' }`; each child's terminal outcome is signalled back (`child-completed`, retried on revision conflicts); the parent resumes when the last child finishes | `runtime.ts`, `workflows/local_activities.ts` | — |
| Workflow activities call the agents | Yes | ✅ `Provision_Sovereign_Ledger` v2 (Agent 5 → Agent 4 → CAB gate → Agent 2 → Agent 3 → GitOps) runs on the real agents over HTTP in serve mode; scripted stand-ins remain for the standalone demo and tests | `workflows/provision_sovereign_ledger.ts`, `tools/e2e` | — |
| Develop_Domain_Microservice | — | ✅ Domain agent designs (model + policy) → Agent 3 scans the blueprint → CAB gate (HIGH+; CDE scaffolds are CRITICAL) → domain agent generates → GitOps publication (simulated PR; scaffold written to `GENERATED_DIR` when set) | `workflows/develop_domain_microservice.ts` | Real Git provider adapter (open the pull request) |
| Develop_Estate | — | ✅ Agent 2 tags every bounded context with its owning domain (model, with the catalogue's keyword mapping as fallback); one child `Develop_Domain_Microservice` per context, routed to the matching domain agent; summary of what was published, halted or failed | `workflows/develop_estate.ts` | Human assignment of unmapped contexts (today they are skipped and listed) |
| Agent 1: PRD ingestion → RTM | Jira → Jama | 🟡 Zod-validated webhook, PII masking, LLM domain inference, RTM row and matrix; `JamaRestApi` (`POST /rest/v1/items`) selected in live mode when `JAMA_*` are set, simulated adapter otherwise; activity `agent1.ingest` | `apps/agent1-ingestion` | Jira webhook receiver; Jama field mapping per project |
| Agent 2: topology extraction and split | SLM + LLM | ✅ SLM extraction, LLM bounded-context split with owning domain, deterministic DDL per context (CDE isolation); activity `agent2.proposeTopology` | `apps/agent2-topographer` | Richer DDL templates |
| Agent 3: compliance verdict, TRA, hard stop | Yes | ✅ Deterministic CDE-bypass rule that the model cannot override, model verdict (exact-only cache), rules table (TRA ids, remediation), pipeline halt, incident publication; activity `agent3.scanDesign` halts the workflow with the TRA summary | `apps/agent3-scoper` | Retrieval of regulatory rules from the corpus (`002_regulatory_corpus.sql`) into the prompt |
| Agent 3: kill switch on CRITICAL violations | Yes | 🟡 Triggers `KillSwitch` when severity ≥ policy threshold and the LLD carries an origin workload identity; live adapters as above | `apps/agent3-scoper/src/agent.ts` | Rehearsal before arming |
| Agent 4: Build vs Buy with HITL | Yes | ✅ ARB weights (30/20/25/25), model-scored custom option, risk classification; `assess()` (no human step, used by the orchestrator's durable CAB gate) and `run()` (in-process HITL); activities `agent4.assess`, `agent4.govern` | `apps/agent4-governor` | GitOps trigger (ArgoCD) after approval |
| Agent 5: DORA / tech-debt audit | Yes | 🟡 CMDB CDC event contract, model assessment, deterministic TDI + Tech Radar ring; `JiraRestIssueTracker` (`POST /rest/api/3/issue`) in live mode when `JIRA_*` are set; activity `agent5.assessTechDebt` | `apps/agent5-dora` | Kafka subscription to the CDC topic in serve mode; DORA four-key metrics themselves are not computed |
| Domain developer agents (7) | — | ✅ One codebase, one worker per domain (`REDBANK_DOMAIN`): model proposes a `ServiceDesign` (aggregates, commands, queries, events, dependencies, exposure) → deterministic domain policy repairs it (forbidden fields removed, sensitive fields tokenised/encrypted/hashed, exposure and residency enforced, risk classified, every change recorded) → deterministic scaffold: README, compliance mapping, OpenAPI 3.1, AsyncAPI 3, PostgreSQL migration with protection columns and outbox, TypeScript service skeleton (Zod types, `node:http` API with FAPI 2.0 DPoP or mesh identity, transactional outbox), contract tests, Dockerfile, CI, Kustomize with Istio STRICT and default-deny NetworkPolicy. Generated services compile and their tests pass ([ADR 0009](adr/0009-domain-developer-agents.md)) | `apps/domain-agent` | Language targets beyond TypeScript; handler implementation is the developers' work |
| Executive portal | Yes | ✅ Static site, served with `npm run start:portal` | `apps/storyboard-ui` | Content is narrative; keep it aligned with this file |

## Platform and delivery

| Capability | Documented target | Today | Gap / next step |
| :-- | :-- | :-- | :-- |
| Monorepo build | npm workspaces | ✅ TypeScript project references (`tsc -b`), dependency-ordered; every workspace has a `package.json`; `tools/e2e` workspace | Commit `package-lock.json` after the first `npm install` so CI can use `npm ci` |
| Tests | — | ✅ 188 tests with Node's built-in runner: unit, adapter contracts (fake inference, Jama, Jira, Kubernetes, Istio, Kafka REST servers), HTTP toolkit, gateway, orchestrator API, workflows and child workflows, domain policy and generator determinism, and an end-to-end suite that boots the gateway, the orchestrator and all twelve workers over real sockets | Integration tests against real PostgreSQL/vLLM in a nightly job |
| CI | — | ✅ GitHub Actions: build, test, smoke-run every app, build one image | Image publishing, SBOM, dependency scanning |
| Containers | EKS via ArgoCD | ✅ Multi-stage `node:22-slim` images (non-root, tests pruned, `AGENT_MODE=serve`), Compose runs the whole fleet (gateway, orchestrator, 5 governance agents, 7 domain agents) in serve mode | Image publishing to the in-country registry |
| Kubernetes | EKS via ArgoCD | 🟡 Kustomize base + `mock`/`live` overlays (`deploy/k8s`): namespaces, ConfigMap/Secret templates, Deployments, orchestrator PVC, Istio `PeerAuthentication` STRICT and caller allow-lists, default-deny NetworkPolicies, Agent 3 kill-switch RBAC, Prometheus `PodMonitor` | ArgoCD `Application`; External Secrets; not applied to a cluster from this repository |
| Observability | Datadog/Splunk | 🟡 Structured logs (JSON format), FinOps summary per run, Prometheus `/metrics` on every service | Traces (OpenTelemetry); dashboards |
| Data residency controls | UAE-only VPC, air-gapped GPU subnet | 🔲 Infrastructure is not in this repository (the NetworkPolicies assume `inference` and `data` namespaces in-country) | Terraform/CDK for VPC, subnets without IGW, RDS, MSK, EKS, GPU nodes |

## Claims that require evidence before external use

The following statements appear in the presales material as targets. None is measured by anything in this
repository; they must be validated in a PoC before being quoted as results.

* "Reduces manual compliance documentation effort by 90 %" (Agent 1 RTM).
* "Accelerates engineering velocity by 40 %".
* "Mathematically prevents regulatory breaches from reaching production" — the framework *deterministically
  halts* designs that violate coded rules and a model verdict; it does not prove the absence of violations.
* Generated microservice scaffolds are starting points: contracts, schema, security posture and tests are
  generated; the business logic behind each handler is not.
* Per-token pricing in `.env.example` is an attribution model for internal FinOps, not a vendor price list.

## Suggested delivery order

1. Commit the lockfile, enable CI, and run the mock suite on every pull request.
2. Live inference: point `VLLM_BASE_URL` at the GPU subnet; validate `json_schema` structured output with the vLLM
   version in use; configure the embedding model and switch the cache to pgvector (`pg` pool + `SqlExecutor`).
3. Deploy the fleet in serve mode (`docker compose up`, then `kubectl apply -k deploy/k8s/overlays/mock`); set a
   real `INTERNAL_SERVICE_TOKEN`; register the first-party client keys in `GATEWAY_ALLOWED_JKTS`.
4. Slack approvals: incoming webhook (`SLACK_WEBHOOK_URL`) + interactivity request URL → `POST /v1/approvals/:id`
   on the gateway; set `SLACK_SIGNING_SECRET`.
5. External systems: `JAMA_*`, `JIRA_*`, `KAFKA_REST_URL`; then the containment adapters (`KUBERNETES_*`,
   `KAFKA_CLUSTER_ID`, `DATABASE_URL`) — each rehearsed in a non-production namespace before the kill switch is armed.
6. Move the workflow definitions onto the Temporal SDK; the activity contracts and the domain workflows stay.
7. Wire `gitops.publishScaffold` to the Git provider so `Develop_Domain_Microservice` opens real pull requests.
