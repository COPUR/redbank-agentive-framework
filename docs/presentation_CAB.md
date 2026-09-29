# Change Advisory Board (CAB) Presentation Deck

**Audience:** Site Reliability Engineers (SREs), Release Managers, IT Ops Leads.
**Objective:** Secure deployment sign-off by demonstrating operational resilience, durable workflow state,
self-healing inference and automated human fail-safes — and by naming the operational gaps still open.

---

## Slide 1: Deployment and monorepo operations

**Title:** Fine-grained, GitOps-ready microservices

- **Structure:** npm workspaces with TypeScript project references; two shared libraries (cognitive core,
  security guards) and seven deployable apps, each with its own `Dockerfile` built from the repository root
  (`node:22-slim`, non-root, tests pruned).
- **Local and CI:** `docker compose` profiles for services, agents and infrastructure (pgvector); GitHub Actions
  builds, tests and smoke-runs every app in mock mode on each change.
- **Observability:** structured logging (text or JSON) with the agent id on every line and PII redaction applied
  before the line is written; a FinOps summary per run; audit, incident and decision events on the event bus.
  Metrics/traces (OpenTelemetry) and the Helm/ArgoCD manifests are the next operational deliverables.

---

## Slide 2: Stateful orchestration

**Title:** Durable execution for decisions that wait on humans

- **Risk:** a CAB approval may take days; holding a process open for it is fragile, and losing the context on a
  restart is unacceptable.
- **Solution:** workflows persist their state after every step and *suspend* when a human is needed; the
  approval is a signal that resumes them, in the same process or another.
- **Today:** an interim durable runtime with a file-backed store — restart and resume are demonstrated by the
  orchestrator demo and by tests. **Target:** Temporal.io with the same workflow definitions; the interim
  runtime is single-node and must not be scaled out before that migration.

---

## Slide 3: Automated error recovery (self-healing inference)

**Title:** Resilient inference pipelines

- **Risk:** the model returns malformed JSON or violates the output contract.
- **Mechanism:** `CognitiveClient` parses and validates every response against a Zod schema; on rejection it
  appends the rejected output and the exact validator issues to the conversation and retries (bounded by
  `LLM_MAX_RETRIES`); transport errors retry with backoff; exhaustion raises a typed error the workflow can act on.
- Every attempt is priced and attributed, so recovery cost is visible in the FinOps summary.

---

## Slide 4: Human-in-the-loop

**Title:** Retaining human authority on critical paths

- The framework never deploys a high-risk change autonomously.
- **Mechanism:** `HitlManager` applies a risk policy, posts the request to the `#architecture-cab` Slack channel
  and suspends. The human's click reaches the gateway as a Slack interaction whose HMAC signature and timestamp
  are verified; manual decisions require a DPoP-authenticated call. Decisions record their evidence — a
  simulated approval is labelled unverified and can never unblock a deployment in live mode.
- Without Slack configured, live mode waits for a verified callback and times out; it never auto-approves.

---

## Slide 5: DORA metrics and technical-debt control

**Title:** Continuous semantic reconciliation

- Agent 5, the "DORA auditor" (DevOps Research & Assessment sense — not the EU regulation), consumes CMDB change
  events.
- It computes the **Technical Debt Index** (complexity × risk weight) deterministically from the model's
  observations and assigns a Tech Radar ring; a coupled monolith or an out-of-band production change lands on
  `HOLD` and raises a `TECH-DEBT-REFACTOR` epic.
- Today the event source is the in-process bus and the issue tracker is simulated; the Kafka subscription and
  the Jira adapter are on the roadmap.

---

## Slide 6: Operational readiness checklist

**Title:** What the CAB should require before a live pilot

- `package-lock.json` committed and CI green; images built from tagged commits.
- Live inference endpoint reachable only from the application subnet; structured-output mode validated
  against the deployed vLLM version.
- Slack app with interactivity URL pointing at `/v1/approvals/:id`; signing secret in the secret store.
- pgvector database with `data/migrations` applied; `VLLM_EMBEDDING_DIMENSIONS` matching the model.
- Kill switch left in `skipped`/reporting mode until the Istio/Kubernetes/Kafka adapters have been rehearsed in a
  non-production namespace.
- Runbook: how to approve manually with a DPoP-signed call when Slack is unavailable.
