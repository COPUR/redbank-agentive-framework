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
- **Event-Driven Backbone:** AWS MSK (Apache Kafka)- **Cognitive Orchestration:** Temporal.io manages durable, stateful intent-driven workflows, replacing legacy stateless architectures.
- **Security & Zero-Trust:** Streaming DLP via Security SLMs block prompt injections. Hardware Kill Switches can autonomously sever rogue agents via Istio SPIFFE revocation.mbedding regulatory guidelines (PCI-DSS v4, GDPR, CBUAE Circular 3/2025).

> For detailed financial teardowns and SLA thresholds, please refer to the [High-Level Design (HLD)](docs/HLD.md).

## 5. Executive & Presales Documentation

To present this framework to internal stakeholders and external clients, please utilize the following generated assets:

- 📊 **Architecture Review Board:** [ARB Presentation Deck](docs/presentation_ARB.md) (For CISO / Enterprise Architects)
- 📊 **Change Advisory Board:** [CAB Presentation Deck](docs/presentation_CAB.md) (For SREs / Release Managers)
- 💼 **Sales Engineering:** [Proof of Concept (PoC) Guide](docs/presales_PoC.md) (Live Demo Guide)
- 💼 **Commercial Presales:** [Request for Proposal (RFP) Response](docs/presales_RFP.md) (Vendor Capability Matrix)

---

## 6. Installation & Initialization

---

## 3. The BDAT Approach (Business, Data, Application, Technology)
Our architecture cleanly maps to the standard TOGAF BDAT domains, ensuring every component has a distinct bounded context:

- **Business Architecture:** Automated Jira/Confluence integration (via Agent 1) ensures BIAN (Banking Industry Architecture Network) domain alignment (e.g., Consumer Account, Card Authorization). Comala Workflows enforce strict PRD lifecycles.
- **Data Architecture:** Database-per-service isolation for Open Banking. `tbl_accounts` and `tbl_cards` are physically separated to prevent lateral transit. A zero-trust Data Masking layer (`packages/security-lib/`) intercepts and strips raw IBANs/PANs before they reach logging streams.
- **Application Architecture:** Low-level FAPI2-compliant API schemas (`packages/shared-core/` utilizing Zod) validate inbound requests. Multi-agent pods process design drift continuously.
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

> Detailed pipeline states are documented in the [Low-Level Design (LLD)](docs/LLD.md).

---

## 6. C4 Architectural Diagrams (Rendered)

To visualize the system across different layers ofAn Enterprise-grade, Zero-Trust Monorepo designed to autonomously engineer, orchestrate, and validate Core Banking architectures. Powered by an isolated LLaMA-3-70B model, Compute-Aware Routing, and Stateful Temporal.io workflows. sits at the center of the enterprise, interacting with human product owners, identity providers, and local AI engines.

![System Context Diagram](docs/c4_context.svg)

### 6.2 Container Diagram (Level 2)
Breaks down the Application Architecture into its isolated execution boundaries inside AWS EKS.

![Container Diagram](docs/c4_container.svg)

### 6.3 Component Diagram: Multi-Agent Logic (Level 3)
Explores the internal components of the Node.js Agent Pods, specifically mapping the Five Agent Personas, API Gateway, and Shared Libraries.

![Component Diagram](docs/c4_component.svg)

---

## 7. Low-Level Design (LLD) Implementation Notes
The implementation is strictly typed and managed within an `npm workspaces` Monorepo:
- **Express Routes:** FAPI2 enforced APIs defined in `apps/api-gateway/src/routes.ts`.
- **Zod Schemas:** Found in `packages/shared-core/` to strictly parse and validate inbound Kafka payloads and HTTP requests.
- **KafkaJS:** Powering the `apps/saga-orchestrator/` to provide compensation logic in the event of Core Banking timeouts.
- **Node-Postgres (`pg`):** Driving vector similarity matching inside the Security Scoper and DB Migrations.

## 8. Deployment
Refer to the embedded `Dockerfile` inside each `apps/*` directory for building the isolated Node.js agent images. GitOps synchronization is handled externally via ArgoCD targeting our EKS manifest repository.
