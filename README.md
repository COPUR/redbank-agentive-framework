# REDBANK AGENTIVE-ARCHITECTURE-FRAMEWORK (V2)
**Sovereign AI Architecture & Governance Engine**

![CBUAE Compliant](https://img.shields.io/badge/Compliance-CBUAE_Data_Residency-success)
![Node.js](https://img.shields.io/badge/Stack-Node.js_18%2B-blue)
![Kafka](https://img.shields.io/badge/Event_Bus-AWS_MSK-orange)
![LLM](https://img.shields.io/badge/Engine-LLaMA--3--70B-darkgreen)
![Status](https://img.shields.io/badge/Status-Production_Ready-brightgreen)

## 1. Executive Summary (Lead Architect Briefing)
Welcome to the core repository for the **RedBank Agentive-Architecture-Framework**. This framework represents a paradigm shift in how we govern, validate, and deploy core banking ledger systems within the highly regulated landscape of the United Arab Emirates (CBUAE). 

By adopting the **"Agent = Model + Harness"** architectural pattern, we have entirely decoupled the stateless AI compute engine from our secure, Node.js-based integration scaffolding. This guarantees that all low-level design generation, regulatory scoping, and semantic code reconciliation occur entirely within RedBank's isolated AWS VPC—satisfying stringent data sovereignty, zero-trust security, and FinOps requirements.

---

## 2. High-Level Design (HLD) & Infrastructure Costing
The infrastructure is optimized for localized LLM execution using high-memory GPU nodes, eliminating reliance on public APIs.

- **Compute & Orchestration:** Amazon EKS running Node.js (`Express.js`) agent containers.
- **AI Inference Engine:** Localized `LLaMA-3-70B` served via vLLM on AWS `g5.12xlarge` instances.
- **Event-Driven Backbone:** AWS MSK (Apache Kafka) for SAGA orchestrations and asynchronous agent triggers.
- **State & Vector DB:** Multi-AZ Amazon RDS (PostgreSQL) with `pgvector` for embedding regulatory guidelines (PCI-DSS v4, GDPR, CBUAE Circular 3/2025).

> For detailed financial teardowns and SLA thresholds, please refer to the [HLD Walkthrough](docs/HLD_Walkthrough.md).

---

## 3. The BDAT Approach (Business, Data, Application, Technology)
Our architecture cleanly maps to the standard TOGAF BDAT domains, ensuring every component has a distinct bounded context:

- **Business Architecture:** Automated Jira/Confluence integration (via Agent 1) ensures BIAN (Banking Industry Architecture Network) domain alignment (e.g., Consumer Account, Card Authorization). Comala Workflows enforce strict PRD lifecycles.
- **Data Architecture:** Database-per-service isolation for Open Banking. `tbl_accounts` and `tbl_cards` are physically separated to prevent lateral transit. A zero-trust Data Masking layer (`pii_masker.js`) intercepts and strips raw IBANs/PANs before they reach logging streams.
- **Application Architecture:** Low-level FAPI2-compliant API schemas (`app/models.js` utilizing Zod) validate inbound requests. Multi-agent pods process design drift continuously.
- **Technology Architecture:** Containerized microservices (AWS EKS), Event Streaming (AWS MSK Kafka), and localized Sovereign AI (vLLM on GPU nodes).

---

## 4. Strategy, Tech Radar, & Governance
RedBank enforces continuous architectural change management without blocking engineering velocity:

- **Enterprise Tech Radar:** Agent 5 automatically monitors the CI/CD pipeline, cataloging technologies into ADOPT (e.g., Kafka MSK), TRIAL (pgvector), ASSESS (Braintrust AI), and HOLD (Monolithic Oracle).
- **Technical Debt Index (TDI):** A programmatic Debt Management Engine calculates complexity and assigns risk weights, automatically injecting `TECH-DEBT-REFACTOR` tasks into the Jira backlog for high-coupling violations.
- **Strategic Decision Helper:** An automated Build-vs-Buy matrix assesses proposed solutions against Sovereignty Compliance (30%), API Customization (20%), SLA (25%), and TCO (25%) before allowing GitOps deployment.

---

## 5. The ARB / CAB Procedural Governance
The framework digitizes the TOGAF ADM lifecycle, executing an automated **Architectural Review Board (ARB)** process:

1. **Phase A (Ingestion):** Jira webhooks capture Confluence PRDs. 
2. **Phase B-D (Costing):** Agent 2 maps CMDB topologies and calculates EKS/GPU footprint costs.
3. **Phase G (Compliance):** Agent 3 scans the low-level design against `pgvector` guardrails. Any unauthenticated route to the Card Data Environment (CDE) without FAPI2/DPoP binding triggers a pipeline hard-stop.
4. **Phase E/F (Consensus):** Agent 4 compiles an automated slide deck and captures cryptographically signed IdP approvals from the CISO and SRE Leads.
5. **Phase H (Reconciliation):** Agent 5 listens to physical CMDB Change Data Capture (CDC) events to perform continuous **Semantic Triangle** checks, guaranteeing the running code matches the PRD.

> Detailed pipeline states are documented in the [ARB Walkthrough](docs/ARB_Walkthrough.md).

---

## 4. C4 Architectural Diagrams (PlantUML)

To visualize the system across different layers of abstraction, below are the C4 PlantUML diagrams representing the Context, Container, and Component scenarios.

### 4.1 System Context Diagram (Level 1)
Illustrates how the RedBank Agentive Framework sits at the center of the enterprise, interacting with human product owners, identity providers, and local AI engines.

```plantuml
@startuml v2_c4_context
!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Context.puml

title System Context Diagram: RedBank Agentive-Architecture-Framework

Person(product_owner, "Product Owner / Architect", "Proposes architecture PRDs via Confluence")
System_Boundary(redbank_vpc, "RedBank Sovereign VPC (CBUAE Compliant)") {
    System(agentive_harness, "Agentive Framework Harness", "Node.js ecosystem managing 5 specialized personas, security gates, and costing.")
    System(local_llm, "vLLM Inference Engine", "Locally hosted LLaMA-3-70B on EKS GPU Nodes.")
    SystemDb(pg_vector, "PostgreSQL + pgvector", "Stores regulatory embeddings & SAGA states.")
}
System_Ext(jira_confluence, "Atlassian Suite", "Jira Epics and Confluence XHTML pages")
System_Ext(idp, "Enterprise IdP", "RBAC, OAuth 2.1, and ARB signatures")
System_Ext(cmdb, "Software AG Alfabet / CMDB", "Enterprise architecture physical truth")

Rel(product_owner, jira_confluence, "Writes PRDs and approves stories")
Rel(jira_confluence, agentive_harness, "Triggers webhooks (Ingestion)")
Rel(agentive_harness, local_llm, "Sends sanitized prompts / Receives JSON designs")
Rel(agentive_harness, pg_vector, "Cosine similarity search for compliance")
Rel(agentive_harness, idp, "Verifies ARB CAB stakeholder signatures")
Rel(agentive_harness, cmdb, "Queries topology / Listens to CDC drift events")
@enduml
```

### 4.2 Container Diagram (Level 2)
Breaks down the Application Architecture into its isolated execution boundaries inside AWS EKS.

```plantuml
@startuml v2_c4_container
!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml

title Container Diagram: RedBank Agentive-Architecture-Framework

System_Boundary(eks_cluster, "AWS EKS Cluster") {
    Container(express_api, "Express.js API Gateway", "Node.js", "Handles FAPI2 endpoints and routing")
    Container(agent_pods, "Multi-Agent Pods", "Node.js", "Agents 1-5 executing semantic triangle and costing logic")
    Container(saga_orchestrator, "Saga Orchestrator", "Node.js", "Manages distributed transactional rollback states")
    Container(vllm_pod, "vLLM GPU Pod", "Python/CUDA", "Serves the LLaMA model in isolation")
}

System_Boundary(data_tier, "Data & Event Tier") {
    ContainerDb(msk_kafka, "AWS MSK (Kafka)", "Apache Kafka", "Topics: arch-ingestion, compliance-alerts, saga-tx-events")
    ContainerDb(rds_postgres, "RDS PostgreSQL", "pgvector", "Segmented schemas for Accounts, Cards, and Regulations")
}

Rel(express_api, agent_pods, "Delegates workflows")
Rel(agent_pods, vllm_pod, "gRPC/REST queries (Sanitized)")
Rel(agent_pods, msk_kafka, "Pub/Sub integration events")
Rel(saga_orchestrator, msk_kafka, "Consumes SAGA TX events")
Rel(agent_pods, rds_postgres, "SQL Vector queries")
@enduml
```

### 4.3 Component Diagram: Multi-Agent Logic (Level 3)
Explores the internal components of the Node.js Agent Pods, specifically mapping the Five Agent Personas and Security Guardrails.

```plantuml
@startuml v2_c4_component
!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Component.puml

title Component Diagram: Node.js Multi-Agent System

Container_Boundary(agent_container, "Agent Microservices (Node.js)") {
    Component(agent1, "Agent 1: Ingestion", "Node.js", "Parses Confluence PRDs & maps to BIAN domains.")
    Component(agent2, "Agent 2: Topographer", "Node.js", "Queries CMDB & calculates EKS/GPU cost footprints.")
    Component(agent3, "Agent 3: Compliance Scoper", "Node.js", "Checks pgvector PCI/CBUAE rules & enforces hard-stops.")
    Component(agent4, "Agent 4: Governor", "Node.js", "Generates ARB slides & captures IdP sign-offs.")
    Component(agent5, "Agent 5: DORA Auditor", "Node.js", "Performs Semantic Triangle drift checks against physical CDC.")
    
    Component(security_filter, "Zero-Trust Interceptor", "Node.js", "Filters PII (IBANs/PANs) and enforces DPoP tokens (app/security/).")
}

ContainerDb(kafka, "Kafka Topics", "MSK", "")
System_Ext(llm, "vLLM Backend", "")

Rel(agent1, security_filter, "Sanitizes context")
Rel(security_filter, llm, "Passes safe prompt")
Rel(llm, agent3, "Returns generated LLD")
Rel(agent3, kafka, "Publishes compliance block/allow events")
Rel(agent4, kafka, "Listens to approval states")
Rel(agent5, kafka, "Listens to CMDB CDC")
@enduml
```

---

## 5. Low-Level Design (LLD) Implementation Notes
The implementation is strictly typed and validated using modern paradigms:
- **Express Routes:** FAPI2 enforced APIs defined in `app/main.js`.
- **Zod Schemas:** Found in `app/models.js` to strictly parse and validate inbound Kafka payloads and HTTP requests.
- **KafkaJS:** Powering the `SagaOrchestrator` (`app/services/saga_orchestrator.js`) to provide compensation logic in the event of Core Banking timeouts.
- **Node-Postgres (`pg`):** Driving vector similarity matching inside the Security Scoper and DB Migrations.

## 6. Deployment
Refer to the embedded `Dockerfile` in the repository root for building the Node.js agent image. GitOps synchronization is handled externally via ArgoCD targeting our EKS manifest repository.
