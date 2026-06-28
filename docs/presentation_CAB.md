# Change Advisory Board (CAB) Presentation Deck
**Audience:** Site Reliability Engineers (SREs), Release Managers, IT Ops Leads.
**Objective:** Secure deployment sign-off by demonstrating operational resilience, self-healing, transactional safety, and automated Human-in-the-Loop fail-safes.

---

## Slide 1: Deployment & Monorepo Operations
**Title:** Fine-Grained, GitOps-Driven Microservices
- **Structure:** The repository utilizes `npm workspaces` separating `@redbank/shared-core` libraries from deployable `apps/`.
- **Deployment:** Each agent is independently containerized via Docker and deployed to AWS EKS via ArgoCD.
- **Observability:** Centralized Winston logging guarantees that PII is masked prior to being ingested by Datadog/Splunk.

---

## Slide 2: Distributed Transaction Safety (SAGA)
**Title:** Preventing Ledger Corruption in Open Banking
- **Risk:** High network latency can cause rollback compensation events to arrive out-of-order, corrupting account balances.
- **Solution:** Kafka-driven SAGA Orchestration.
- **Execution:** The `saga-orchestrator` pod consumes `saga-tx-events` and implements Pessimistic State-Locking (`PENDING`, `COMMITTED`, `ROLLED_BACK`). If a rollback arrives before a start event, the state is locked permanently, neutralizing the threat.

---

## Slide 3: Automated Error Recovery (Self-Healing)
**Title:** Resilient AI Inference Pipelines
- **Risk:** The LLM generates malformed JSON, crashing the pipeline.
- **Solution:** The `vLLMClient` features a Self-Healing `while` loop.
- **Execution:** If `Zod` validation throws a `SyntaxError`, the Node.js harness intercepts the crash, appends the error stack trace to the prompt, and automatically retries the inference (up to 3 times) without paging on-call engineers.

---

## Slide 4: Human-in-the-Loop (HITL)
**Title:** Retaining Human Authority on Critical Paths
- We do not allow the AI to deploy high-risk changes autonomously.
- **Mechanism:** The `HitlManager` intercepts critical actions (e.g., massive infrastructure provisioning).
- **Execution:** It explicitly suspends the Node.js execution thread and dispatches a webhook to the `#architecture-cab` Slack channel. Execution only resumes upon cryptographic IdP sign-off by a Human Release Manager.

---

## Slide 5: DORA Metrics & Tech Debt Control
**Title:** Continuous Semantic Reconciliation
- Agent 5 (DORA Auditor) continuously listens to CMDB Change Data Capture (CDC) events.
- It calculates the **Technical Debt Index (TDI)** by multiplying Component Complexity by Risk Weight.
- **Action:** If a monolithic deployment bypasses the CI/CD pipeline, Agent 5 flags it as `HOLD` on the Enterprise Tech Radar and automatically generates a `TECH-DEBT-REFACTOR` Epic in Jira to maintain architectural hygiene.
