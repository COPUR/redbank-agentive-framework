# RedBank Agentive-Architecture-Framework
## Architecture Master Codex v3.0

**Classification:** RESTRICTED / INTERNAL ONLY
**Purpose:** Master inventory of the Monorepo architecture for the Sovereign AI Harness, reflecting all Event-Driven, FinOps, and HITL enhancements.

---

### 1. Root Workspace Configuration
- **Build System:** `npm workspaces` enabling local module resolution across `@redbank/` boundaries.
- **Language:** TypeScript 5.3+ strictly enforced via `tsconfig.base.json`.

### 2. Applications Tier (`apps/`)
Deployable microservice pods running on AWS EKS. These pods orchestrate the business logic, adhering strictly to the **Deterministic Sandwich Pattern**.

| Application | Domain | Responsibility & Integrations |
| :--- | :--- | :--- |
| `api-gateway` | Edge | Express.js REST API exposing FAPI2 endpoints (`/api/v1/accounts`). Handles DPoP verification and publishes `TxStarted` events to Kafka. |
| `saga-orchestrator` | Orchestration | Kafka Consumer subscribing to `saga-tx-events`. Enforces strict state-locks (PENDING, COMMITTED, ROLLED_BACK) resolving Core Banking out-of-order latency issues. |
| `agent1-ingestion` | Business | Ingests Jira PRDs, scrubs PII, queries vLLM for BIAN domain inference, and executes bi-directional Jama Software traceability syncs. |
| `agent2-topographer` | Data | Infers CMDB boundaries via LLM. Deterministically generates exact PostgreSQL topology schemas (`tbl_accounts`, `tbl_cards` in isolated CDE). |
| `agent3-scoper` | Compliance | Intercepts LLDs to enforce PCI-DSS CDE boundaries. If vLLM detects missing FAPI2 logic, deterministically triggers a Targeted Risk Analysis (TRA) and halts GitOps. |
| `agent4-governor` | Governance | Evaluates Custom Build vs Commercial SaaS via deterministic weighted matrices. **Integrates HITL:** Suspends execution to require Human-in-the-Loop CAB sign-offs for High-Risk matrix results. |
| `agent5-dora` | Technology | Listens to CMDB CDC events. Calculates Technical Debt Indexes (TDI). Integrates monolithic couplings directly into the Enterprise Tech Radar. |

### 3. Shared Libraries Tier (`packages/`)
Internal dependencies published securely across the workspace.

| Package | Responsibility |
| :--- | :--- |
| `@redbank/shared-core` | Universal Zod Schemas. Contains the `KafkaManager` (Event Bus Client), the `HitlManager` (Human-in-the-Loop interceptor), and the `vLLMClient` (featuring FinOps tracking and Self-Healing retry loops). |
| `@redbank/security-lib` | Zero-Trust guards. Contains the `Sanitizer` class (intercepting and masking 16-digit PANs and Emails) and DPoP signature verifiers. |
