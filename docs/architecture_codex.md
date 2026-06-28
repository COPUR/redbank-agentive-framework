# RedBank Agentive-Architecture-Framework
## Architecture Master Codex v4.0 (AI-Native)

**Classification:** RESTRICTED / INTERNAL ONLY
**Purpose:** Master inventory of the Monorepo architecture, reflecting the migration to an AI-Native Cognitive Framework, Temporal Orchestration, and Semantic Caching.

---

### 1. Root Workspace Configuration
- **Build System:** `npm workspaces` enabling local module resolution across `@redbank/` boundaries.
- **Language:** TypeScript 5.3+ strictly enforced via `tsconfig.base.json`.

### 2. Applications Tier (`apps/`)
Deployable microservice pods running on AWS EKS. These pods orchestrate the business logic, adhering strictly to the **AI-Native Cognitive Paradigm**.

| Application | Domain | Responsibility & Integrations |
| :--- | :--- | :--- |
| `agent-gateway` | Edge | Replaces the legacy API Gateway. This is the **Cognitive Orchestration Layer**. It streams all ingress payloads through a fast `SecuritySLM` to detect and drop Prompt Injections before they hit the agent fleet. |
| `temporal-orchestrator` | Orchestration | Replaces static Kafka Sagas. Uses a Stateful Actor-Model (Temporal.io) to manage durable, long-running workflows. Allows execution threads to pause for days while awaiting Human-in-the-Loop approvals without consuming Node.js RAM. |
| `agent1-ingestion` | Business | Ingests Jira PRDs. Automatically checks the `SemanticCache` (pgvector). If an intent match is found, it bypasses the LLM GPU entirely, drastically lowering FinOps costs. |
| `agent2-topographer` | Data | Executes **Compute-Aware Routing**. It sends simple extraction tasks to a cheap SLM (`askSLM`), and routes heavy architectural reasoning to the 70B LLM (`askLLM`). |
| `agent3-scoper` | Compliance | The Regulatory Enforcer. If a strict violation is detected (e.g., CDE bypass), it triggers the **Deterministic Kill Switch**, neutralizing the rogue agent. |
| `agent4-governor` | Governance | Evaluates Custom Build vs SaaS matrices. Integrates with the `HitlManager` to suspend its Temporal workflow pending cryptographically signed Slack approvals for high-risk decisions. |
| `agent5-dora` | Technology | Listens to CMDB CDC events. Calculates Technical Debt Indexes (TDI). Integrates monolithic couplings directly into the Enterprise Tech Radar. |

### 3. Shared Libraries Tier (`packages/`)
Internal dependencies published securely across the workspace.

| Package | Responsibility |
| :--- | :--- |
| `@redbank/shared-core` | Universal Zod Schemas. Contains `vLLMClient` (Compute-Aware Routing & Self-Healing Error Loops), `HitlManager` (Slack Intercepts), and `SemanticCache` (Vector intent matching). |
| `@redbank/security-lib` | Zero-Trust guards. Contains `Sanitizer` (PII masking), `SecuritySLM` (Streaming DLP for Prompt Injections), and `KillSwitch` (SPIFFE identity revocation and Kafka severing). |
