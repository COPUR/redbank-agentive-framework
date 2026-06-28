# RedBank Agentive-Architecture-Framework
## Architecture Codex v2.0 (Monorepo)

**Classification:** RESTRICTED
**Purpose:** Master inventory of the TypeScript Monorepo architecture for the Sovereign AI Harness.

---

### 1. Root Workspace
- **Build System:** `npm workspaces` enabling local module resolution.
- **Language:** TypeScript 5.3+ (`tsconfig.base.json`).

### 2. Applications (`apps/`)
Deployable microservice pods running on AWS EKS:

| Application | Domain | Responsibility |
| :--- | :--- | :--- |
| `api-gateway` | Edge / API | Express.js REST API exposing FAPI2 endpoints and routing traffic to Kafka. |
| `saga-orchestrator` | Orchestration | Kafka Consumer enforcing state-locks (PENDING, COMMITTED, ROLLED_BACK) on `saga-tx-events`. |
| `agent1-ingestion` | Business | Ingests Jira PRDs and executes bi-directional Jama Software traceability syncs. |
| `agent2-topographer` | Data | Generates exact PostgreSQL topology schemas (`tbl_accounts`, `tbl_cards`). |
| `agent3-scoper` | Compliance | Intercepts LLDs to enforce PCI-DSS CDE boundaries, triggering Targeted Risk Analysis (TRA) alerts. |
| `agent4-governor` | Governance | Evaluates Custom Build vs Commercial SaaS solutions via weighted matrices and captures IdP CAB approvals. |
| `agent5-dora` | Technology | Calculates Technical Debt Indexes (TDI) and integrates monolithic metrics into the Enterprise Tech Radar. |

### 3. Shared Libraries (`packages/`)
Internal dependencies published securely across the workspace:

| Package | Responsibility |
| :--- | :--- |
| `@redbank/shared-core` | Universal Zod Schemas (`AccountSchema`), standard loggers, and the central `KafkaManager` client. |
| `@redbank/security-lib` | Zero-Trust guards including PII Pan/IBAN maskers, Log Sanitizers, and DPoP signature verifiers. |
