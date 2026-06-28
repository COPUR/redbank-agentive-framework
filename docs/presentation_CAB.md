# Change Advisory Board (CAB) Presentation Deck
**Audience:** Site Reliability Engineers (SREs), Release Managers, IT Ops Leads.
**Objective:** Secure deployment sign-off by demonstrating operational resilience, stateful workflow durability, self-healing, and automated HITL fail-safes.

---

## Slide 1: Deployment & Monorepo Operations
**Title:** Fine-Grained, GitOps-Driven Microservices
- **Structure:** The repository utilizes `npm workspaces` separating shared cognitive libraries from deployable `apps/`.
- **Deployment:** Each agent is independently containerized and deployed to AWS EKS via ArgoCD.
- **Observability:** Centralized Winston logging guarantees that PII is masked prior to Datadog/Splunk ingestion. FinOps token costs are logged in real-time.

---

## Slide 2: Stateful Orchestration (Temporal.io)
**Title:** Replacing Legacy Sagas with Durable Execution
- **Risk:** Long-running processes (e.g., waiting days for a CAB approval) consume unsustainable Node.js RAM.
- **Solution:** Stateful Actor-Model Workflows.
- **Execution:** We utilize `Temporal.io` to persist the workflow state durably to disk. Node.js execution threads are suspended and freed, resuming only upon external signal hydration.

---

## Slide 3: Automated Error Recovery (Self-Healing)
**Title:** Resilient AI Inference Pipelines
- **Risk:** The LLM generates malformed JSON, crashing the pipeline.
- **Solution:** The `vLLMClient` features a Self-Healing `while` loop.
- **Execution:** If `Zod` validation throws a `SyntaxError`, the Node.js harness intercepts the crash, appends the error stack trace to the prompt, and automatically retries the inference.

---

## Slide 4: Human-in-the-Loop (HITL)
**Title:** Retaining Human Authority on Critical Paths
- We do not allow the AI to deploy high-risk changes autonomously.
- **Mechanism:** The `HitlManager` intercepts critical actions (e.g., massive infrastructure provisioning).
- **Execution:** It explicitly halts the Temporal workflow and dispatches a webhook to the `#architecture-cab` Slack channel. Execution resumes only upon cryptographic IdP sign-off by a Human Release Manager.

---

## Slide 5: DORA Metrics & Tech Debt Control
**Title:** Continuous Semantic Reconciliation
- Agent 5 (DORA Auditor) continuously listens to CMDB CDC events.
- It calculates the **Technical Debt Index (TDI)** by multiplying Component Complexity by Risk Weight.
- **Action:** If a monolithic deployment bypasses the CI/CD pipeline, Agent 5 flags it as `HOLD` on the Enterprise Tech Radar and generates a `TECH-DEBT-REFACTOR` Epic.
