# RedBank Agentive-Architecture-Framework

A Zero-Trust, AI-native monorepo for engineering, orchestrating and validating core-banking
architectures with **locally hosted** language models. Five governance agents, seven domain
developer agents (one per core-banking domain, each able to design and scaffold microservices under
its regulatory policy), a DPoP-authenticated agent gateway and a durable intent orchestrator share
one cognitive core in which a model only ever produces **Zod-validated JSON** and deterministic code
executes every side effect (the *Deterministic Sandwich*). The design targets CBUAE data-residency
obligations and PCI-DSS v4.

> **Status: deployable, version 2.4.0** (2.3.0 was the first deployable release; 2.4.0 adds the human
> console). Everything in this repository builds, runs and is covered by tests in two modes. In **mock
> mode** (the default) every external boundary — inference, embeddings, approvals, events, containment,
> source control — is served by an in-process adapter, so the whole fleet runs offline with no GPU, as
> one process (`npm test`) or as fifteen services (`docker compose up`). In **live mode** the cognitive core talks to an OpenAI-compatible
> inference endpoint (vLLM or SGLang), PostgreSQL + pgvector, Slack, Jama, Jira (REST and webhooks),
> GitHub, the Kafka REST proxy and the Kubernetes/Istio APIs, and is delivered through ArgoCD with
> secrets from AWS Secrets Manager; the durable runtime is an interim implementation of the Temporal.io
> model. Models are grounded in each domain's ubiquitous language — embedded in a vector index, matched
> to every request, and used to detect and correct hallucinations before a human is asked — and
> inference is local first, with an optional, off-by-default cloud escalation tier.
> [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) is the authoritative,
> capability-by-capability account of what is real today and what is still target architecture.

---

## 1. What the framework does

| Component | Role |
| :-- | :-- |
| `apps/agent-gateway` | Cognitive ingress. Verifies RFC 9449 DPoP proofs, rate-limits per client key, validates multimodal attachments, runs every payload (and every text attachment) through a prompt firewall (deterministic heuristics, then a Llama Guard classifier on the `guard` tier), starts the intent's workflow on the orchestrator, lets callers read their workflow, receives signed human-approval callbacks and describes itself at `/openapi.json`. |
| `apps/temporal-orchestrator` | Stateful intent workflows behind an HTTP API. Steps run as activities on the agents (over HTTP in serve mode); a step can *suspend* the workflow (human-in-the-loop, or waiting for child workflows) and the state is persisted so that a different process can resume it later. Temporal.io is the target runtime; the interim runtime is file-backed. |
| `apps/agent1-ingestion` | Ingests Jira PRDs (activity or signed Jira webhook), masks PII, infers the owning BIAN domain on the LLM tier and synchronises a Requirements Traceability Matrix row with Jama. |
| `apps/agent2-topographer` | Compute-aware routing in practice: reads attached architecture diagrams on the vision tier, extracts data topologies on the SLM tier, reasons about bounded-context splits on the LLM tier (grounded in the extracted inventory), generates database-per-service DDL and a Mermaid context map deterministically. |
| `apps/agent3-scoper` | Regulatory enforcer. Deterministic rules, the rules retrieved from the regulatory corpus and a citation-grounded model verdict produce a Targeted Risk Analysis; violations halt the pipeline, CRITICAL ones trigger the autonomous kill switch against the originating agent. |
| `apps/agent4-governor` | Build-vs-Buy governance. Model-scored, code-decided (ARB weights), human-approved: HIGH-risk builds suspend for a Slack-signed approval. |
| `apps/agent5-dora` | DORA auditor. Consumes CMDB change events (activity or the CDC topic), scores a Technical Debt Index, assigns Tech Radar rings and raises refactoring epics. |
| `apps/domain-agent` | Domain developer agents: `accounts`, `cards`, `payments`, `lending`, `customer`, `ledger`, `open-finance`. Learning and analysis skills grow the domain's ubiquitous language and map the bounded context; the vocabulary index hands the model the terms the request is about; the model proposes a service design grounded in the request and the language (near misses corrected with the canonical term, unknowns reviewed by a human); the domain policy repairs it (PAN tokenised, SAD never stored, exposure and residency enforced); a deterministic generator emits a reviewable microservice scaffold (OpenAPI, AsyncAPI, SQL migration, TypeScript skeleton, tests, Dockerfile, CI, Kustomize with Istio STRICT) that is opened as a pull request. |
| `packages/shared-core` | The cognitive core: ports, adapters, `CognitiveClient` (cache → routing → prefill + JSON-schema prompt → Zod validation → grounding → self-healing retry → local-first cascade), `SemanticCache`, `CostLedger`, `HitlManager`, the knowledge layer (ubiquitous language, skills, vocabulary vector index, regulatory corpus), the activity contract and HTTP toolkit (rate limiter, Git provider), the domain catalogue, Prometheus metrics, configuration and the composition root. |
| `packages/security-lib` | Zero-Trust guards: PII sanitiser (Luhn / mod-97 validated), prompt guard, DPoP verification, kill switch over Istio/Kubernetes/Kafka/vector-store ports. |
| `apps/console-ui` | The human console: the **HITL approval queue** (CAB gates, design reviews of ungrounded vocabulary, domain assignments — with the design, scan and build-vs-buy evidence behind each), the **observation dashboard** (one scrape of every service's `/healthz` and `/metrics`: inference tiers, cost, cache, escalations, grounding, workflows, gateway, safety) and a **workflow explorer** (step timelines, history, outputs, recovery). A backend-for-frontend that holds the service token; the browser never does. Identity comes from the ingress' identity-aware proxy (`console-sso` evidence). |
| `apps/storyboard-ui` | Static executive portal (storyboard) for ARB/CAB and presales audiences. |

![System context](docs/c4_context.svg)

The three ideas that make non-deterministic models safe to run against Tier-1 banking systems:

1. **Deterministic Sandwich.** Inputs are validated with Zod and stripped of PII before any inference; the model
   receives the JSON Schema of the exact object it must return; the response is parsed and validated; only the
   validated object reaches business code, which owns every rule and side effect.
2. **Self-healing, grounded inference.** When a response is malformed, violates the contract, or names things
   that exist in neither the request nor the domain's ubiquitous language, the rejected output and the issues —
   including the nearest established term for a near miss — are appended to the conversation and the model is
   asked again (bounded retries, local tiers first, an optional cloud tier last). Every attempt is priced and
   attributed to the agent (FinOps ledger); repeated intents are served from a semantic cache instead of the
   GPU; what still fails is put to a human, never accepted silently.
3. **Humans and hard stops where they matter.** HIGH/CRITICAL decisions suspend until a human signs off through a
   verified channel; compliance violations halt the pipeline; a rogue agent is contained by revoking its mesh
   identity, scaling it to zero, severing its events and freezing its memory — with a report that never claims
   more than the adapters actually did.

Three intent workflows exercise the fleet: `Provision_Sovereign_Ledger` (tech-debt check → build-vs-buy → CAB
approval → topology → compliance scan → GitOps), `Develop_Domain_Microservice` (design → scan → CAB approval →
generate → publish) and `Develop_Estate` (topology → one child workflow per bounded context, routed to the
owning domain's agent).

## 2. Quick start

Requirements: Node.js 22 (see `.nvmrc`), npm 10. No database, GPU or network access is needed for mock mode.

```bash
git clone https://github.com/COPUR/redbank-agentive-framework.git
cd redbank-agentive-framework
npm install            # workspace dependencies (commit the generated package-lock.json)
npm run build          # tsc -b: dependency-ordered build of every package and app
npm test               # builds, then runs the whole node:test suite (314 tests, incl. the end-to-end fleet)
```

Run the demos (each app runs its mock scenario end to end and prints a FinOps summary):

```bash
npm run demo:agents                     # agents 1–5 and the seven domain agents (scaffolds land in .generated/)
node apps/agent-gateway/dist/main.js    # starts the gateway, replays a benign intent, a diagram attachment, injections and a forged proof
node apps/temporal-orchestrator/dist/main.js   # suspends a workflow on approval, resumes it from a *new* runtime, then fans an estate out to domain workflows
npm run demo:console                    # the console takes a domain-assignment decision through its own API against a scripted orchestrator
npm run start:portal                    # executive storyboard on http://localhost:3000
```

Run the fleet as services (serve mode) and drive it through the gateway:

```bash
docker compose up                       # gateway :8080, orchestrator, console :8083, 5 governance agents, 7 domain agents (mock mode)
curl -s localhost:8080/healthz
open http://localhost:8083              # console: approve the CAB gates the demo workflows suspend on, watch the fleet's metrics
# submit an intent with a DPoP proof — docs/LLD.md §10 lists the routes and tools/e2e/src/fleet.test.ts is a complete client;
# the workflow id comes back immediately and GET /v1/workflows/<id> follows it to SUSPENDED (CAB) and COMPLETED
```

Live mode against your own inference endpoint:

```bash
cp .env.example .env                    # then set REDBANK_MODE=live, INTERNAL_SERVICE_TOKEN, VLLM_BASE_URL, model names, SLACK_* …
set -a && . ./.env && set +a
node apps/agent4-governor/dist/main.js
```

`docker compose --profile infra up postgres` adds a PostgreSQL + pgvector instance with the migrations from
`data/migrations` applied (`npm run db:migrate` does the same against any `DATABASE_URL`); `deploy/k8s` holds
the Kustomize base and overlays for a cluster and `deploy/argocd` the ArgoCD applications that deliver them.
See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for every variable.

## 3. Repository layout

```text
.
├── apps/                    deployable services (one workspace each, own Dockerfile)
│   ├── agent-gateway/       node:http server: DPoP, prompt guard, intents, workflow reads, approval callback
│   ├── temporal-orchestrator/ durable workflow runtime + API + the three intent workflows
│   ├── agent1-ingestion/ … agent5-dora/   agent = schemas.ts + agent.ts + activities.ts + fixtures.ts + main.ts + tests
│   ├── domain-agent/        domain developer agents: policy.ts, generator.ts, one worker per REDBANK_DOMAIN
│   ├── console-ui/          human console: approvals.ts (HITL queue), metrics.ts (observation), server.ts (BFF), public/ (the page)
│   └── storyboard-ui/       static portal (not a service)
├── packages/
│   ├── shared-core/         ports/, adapters/, cognitive/, http/, schema/, metrics.ts, config.ts, runtime.ts, bootstrap.ts
│   └── security-lib/        sanitizer.ts, prompt_guard.ts, dpop.ts, kill_switch.ts, kill_switch_adapters.ts
├── tools/e2e/               end-to-end suite: gateway + orchestrator + 12 workers over HTTP in one process
├── deploy/k8s/              Kustomize base (namespaces, mesh policy, network policy, RBAC) + mock/live overlays (External Secrets)
├── deploy/argocd/           ArgoCD AppProject and Applications (mock automated, live from a release tag)
├── data/                    SQL migrations (semantic cache, regulatory corpus, memory freezes, glossary, vocabulary index) and seeds
├── docs/                    HLD, LLD, ADRs, status, configuration, glossary, decks; diagrams/ (Mermaid sources)
├── Dockerfile               multi-stage monorepo image, parameterised with --build-arg APP=<app>
├── docker-compose.yml       the whole fleet in serve mode (mock mode by default)
└── .github/workflows/ci.yml build, test, smoke-run every app, build two images
```

Every workspace follows the same conventions: TypeScript project references (`tsc -b` at the root builds in
dependency order), tests in `src/**/*.test.ts` run by Node's built-in test runner (no test framework
dependency), `index.ts` as a side-effect-free barrel, `main.ts` as the process entry point (`AGENT_MODE=demo|serve`),
and a `demo` script that runs the mock scenario.

## 4. Documentation

| Document | Audience | Content |
| :-- | :-- | :-- |
| [docs/HLD.md](docs/HLD.md) | Architects, CISO | Drivers, target architecture (C4 L1/L2), AI-native patterns, security, operations |
| [docs/LLD.md](docs/LLD.md) | Engineers | Module map, contracts, the cognitive loop, HITL, kill switch, gateway API, orchestrator state model, tests |
| [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) | Everyone | Capability matrix: documented target vs. implemented today, per mode, with next steps |
| [docs/architecture_codex.md](docs/architecture_codex.md) | Engineers | Master inventory of workspaces, modules and files |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Operators | Environment variables, modes, adapter selection |
| [docs/adr/](docs/adr/README.md) | Architects | Architecture decision records |
| [docs/GLOSSARY.md](docs/GLOSSARY.md) | Everyone | BIAN, BDAT, CDE, DPoP, FAPI 2.0, RTM, TDI, TRA … |
| [docs/presentation_ARB.md](docs/presentation_ARB.md) · [docs/presentation_CAB.md](docs/presentation_CAB.md) | Boards | Review-board decks |
| [docs/presales_PoC.md](docs/presales_PoC.md) · [docs/presales_RFP.md](docs/presales_RFP.md) | Presales | Proof-of-concept guide, RFP response matrix |
| [deploy/k8s/README.md](deploy/k8s/README.md) · [deploy/argocd/README.md](deploy/argocd/README.md) | Operators | Kustomize deployment, namespaces, mesh and network policy; ArgoCD delivery |
| [CHANGELOG.md](CHANGELOG.md) | Everyone | What changed in 2.3.0, 2.2.0 and 2.1.0 |

Diagrams are code: the Mermaid sources in `docs/diagrams/` are the single source of truth and
`npm run docs:diagrams` renders the SVGs used by the documents and the portal.

## 5. Development notes

* **Adding an agent.** Copy an existing app: define the output contract in `schemas.ts`, put the logic in an
  `Agent` class that receives its dependencies (`CognitiveClient`, business classes, `EventBus`, `Logger`), keep
  mock fixtures in `fixtures.ts`, expose the work as namespaced activities in `activities.ts`
  (`new ActivityRegistry('agentN').add('operation', …)`), and use `bootstrapAgent({ activities })` in `main.ts`.
  Add the workspace to the root `tsconfig.json` references and the namespace to `AGENT_ENDPOINTS`.
* **Adding a domain.** Add its profile to `packages/shared-core/src/schema/domains.ts` (BIAN service domains,
  PCI scope, regulations, sensitive and forbidden fields, keywords) and a representative design to
  `apps/domain-agent/src/fixtures.ts`; the policy, the generator, the workflows and the compose/Kustomize
  wiring pick it up by id.
* **Adding a workflow.** Define it in `apps/temporal-orchestrator/src/workflows/` (steps, `inputSchema`, step
  input builders; `activity` may be a function of the input for dynamic routing) and register it in `main.ts`;
  the gateway accepts an intent of the same name.
* **Adding an integration.** Implement the port (`packages/shared-core/src/ports/*` or the kill-switch ports in
  `security-lib`) and wire it in `createRuntime()` / `createSecurityRuntime()` under the right mode. Ports are
  small interfaces; the tests for the existing adapters show the expected behaviour.
* **Never put PII in fixtures without expecting it to be masked.** The tests assert that no card number, IBAN or
  e-mail from a fixture reaches a prompt.
* **Versioning.** The software version is the root `package.json` version (2.4.0); the Architecture Codex carries
  its own document revision.

---

Licensed for internal use by RedBank. Regulatory references are engineering summaries; the regulator's
publications are authoritative (see `data/seed_regulations.sql` for the source links).
