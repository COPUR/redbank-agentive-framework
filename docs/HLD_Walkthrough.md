# REDBANK AGENT-FTE-ARCHITECT V2
## HIGH-LEVEL DESIGN (HLD) WALKTHROUGH

**Document Ref:** RB-EAF-V2-HLD  
**Classification:** RESTRICTED - ENTERPRISE ARCHITECTURE DESIGN  
**Version:** 2.0  

---

### 1. EXECUTIVE SUMMARY & PHILOSOPHY
This High-Level Design (HLD) specifies the production-ready implementation of the RedBank Agentive-Architecture-Framework (Agent-FTE-Architect). Built on the "Sandwich Pattern" architecture and mapped directly to the Spotify Organizational Model, this framework serves as a secure, sovereign AI Agent Harness wrapping localized AI compute engines.

The codebase implementation is structured under the standard BDAT (Business, Data, Application, Technology) domains and features automated Cost Estimators, Project Planners, and Procedural Approval Gates to govern RedBank's cloud modernization and core banking ledger decompositions.

### 2. SYSTEM COST & INFRASTRUCTURE FOOTPRINT ESTIMATION
Operating a secure, compliant AI architecture within a highly regulated LFI like RedBank requires completely localized, high-memory GPU node pools to satisfy CBUAE Data Residency and Sovereignty guidelines. 

Below is the precise infrastructure cost estimation for our private VPC:

| Infrastructure Component | Configuration Specifications | Monthly Cost | Annual Cost |
| :--- | :--- | :--- | :--- |
| **EKS GPU Inference Nodes** | 2x AWS g5.12xlarge instances (NVIDIA A10G, 96GB VRAM) running vLLM for localized LLaMA-3-70B model execution. | $8,328.00 | $99,936.00 |
| **EKS CPU Agent Nodes** | 3x AWS m6i.xlarge instances running the 5 agent microservices, entry gateways, security sanitizers, and tracers. | $552.00 | $6,624.00 |
| **Event Messaging Backbone** | AWS MSK (Managed Streaming for Kafka) - 3-broker kafka.m5.large cluster for transactional SAGA messaging. | $350.00 | $4,200.00 |
| **Sovereign Database Tier** | AWS RDS PostgreSQL Multi-AZ db.m6g.xlarge instance (handling pgvector and transaction states). | $720.00 | $8,640.00 |
| **Observability & Ingress** | AWS Secrets Manager, CloudWatch SRE logging targets, and Application Load Balancer gateways. | $470.00 | $5,640.00 |
| **TOTAL ESTIMATED COST** | **Enterprise Private VPC Deployment** | **$10,420.00** | **$125,040.00** |

*Note: Infrastructure costs are optimized using vLLM context caching to prevent runaway model execution costs.*

### 3. PROJECT PLANNER & COST ESTIMATOR MODULES
To prevent runaway cloud expenditures during legacy core decompositions, our Agentive Harness implements a programmatic Cost Estimator and Project Planner engine at the API Gateway layer:

#### 3.1 The Project Planner Engine
When a product owner proposes an architectural project in Confluence, the Project Planner automatically decomposes the requirements into discrete tasks (REQ-001 through REQ-007). It maps these tasks to standard engineering epics in Jira and schedules them into automated, risk-free sandbox run loops.

#### 3.2 The Cost Estimator Engine
For every proposed low-level design (LLD), the Cost Estimator programmatically simulates its production footprint:
1. **Ingress/Egress Footprint:** Estimates transactional volume and API requests.
2. **Storage Footprint:** Analyzes target table sizes, indexes, and historical logs.
3. **Compute Footprint:** Calculates necessary EKS pod allocations and GPU tokens.
4. **SLA Compliance:** If the estimated cost exceeds the business vertical's monthly budget by >15%, it triggers a compliance warning and routes to the Chief FinOps officer for manual review.

### 4. PROCEDURAL APPROVAL PROCESS
The system enforces a strict gate-controlled procedural approval process mapping Agile Scrum directly to the TOGAF ADM lifecycle:

```mermaid
flowchart LR
    A[State 0: Ingestion\nConfluence PRD Webhook] --> B[State 1: Context & Costing\nGraphQL CMDB & Cost Estimator]
    B --> C[State 2: Compliance Scoper\npgvector & local LLM Scan]
    C -->|If Valid| D[State 3: IdP Consensus\nRBAC multi-factor sign-off]
    D --> E[State 4: Slides & GitOps\nAutomated Slides / ArgoCD]
    E --> F[State 5: CDC Alignment\nContinuous Drift Check]
```

1. **State 0 [Jira/Confluence Ingestion] (ADM Phase A):** Approved PRDs trigger a Jira webhook. Agent 1 parses requirements into JSON context blocks and checks Jama Software for previous capability reuse.
2. **State 1 [Context Assembly & Costing] (ADM Phase B-D):** Agent 2 queries CMDB GraphQL APIs to map target relational database topologies. The Cost Estimator runs an infrastructure-cost simulation.
3. **State 2 [Regulatory Verification] (ADM Phase G):** Agent 3 scans LLDs against pgvector rules (CBUAE, PCI, GDPR) and cloud budgets. Critical bypasses (e.g., CDE DB queries without FAPI2) trigger a pipeline hard-stop and compile a PDF Targeted Risk Analysis.
4. **State 3 [IdP Consensus] (ADM Phase G):** Agent 4 verifies group memberships via Enterprise IdP RBAC (CAB, CISO, SRE). Dispatches SMS/Email notifications to capture electronic sign-offs.
5. **State 4 [Slides Generation & Sync] (ADM Phase E/F):** Agent 4 compiles an 8-slide PowerPoint deck visualizing the architectures. Approved manifests sync to ArgoCD GitOps.
6. **State 5 [CMDB CDC Reconciliation] (ADM Phase H):** Agent 5 consumes Change Data Capture (CDC) events over `cmdb-cdc-updates` Kafka topic, automatically running Semantic Triangle checks to alert on logical-to-physical drift.
