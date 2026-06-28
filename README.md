# RedBank Agentive-Architecture-Framework

## 1. Executive Summary

An Enterprise-grade, Zero-Trust Monorepo designed to autonomously engineer, orchestrate, and validate Core Banking architectures. Powered by an isolated LLaMA-3-70B model, Compute-Aware Routing, and Stateful Temporal.io workflows.

The system is strictly aligned with the TOGAF framework, BDAT enterprise layering, and CBUAE Data Residency regulations.

---

## 2. Target Operating Model (TOM) & AI-Native Paradigm

To safely allow non-deterministic AI models to orchestrate Tier-1 financial systems, we have implemented the following AI-Native patterns:

- **The Deterministic Sandwich Pattern:** AI hallucinations are mitigated by wrapping the LLM engine in a deterministic Node.js harness. The AI only outputs Zod-validated JSON, while the harness executes the actual code.
- **Compute-Aware Routing:** Simple tasks are routed to ultra-fast SLMs (Small Language Models), while complex reasoning is sent to the 70B LLM.
- **Semantic Caching:** Utilizing `pgvector`, identical intent requests bypass the GPU entirely, solving thermodynamic scaling limits.
- **Cognitive Orchestration:** Temporal.io manages durable, stateful intent-driven workflows, replacing legacy stateless architectures.
- **Security & Zero-Trust:** Streaming DLP via Security SLMs block prompt injections. Hardware Kill Switches can autonomously sever rogue agents via Istio SPIFFE revocation.

> For detailed financial teardowns and SLA thresholds, please refer to the [High-Level Design (HLD)](docs/HLD.md).

---

## 5. Executive & Presales Documentation

To present this framework to internal stakeholders and external clients, please utilize the following generated assets:

- 📊 **Architecture Review Board:** [ARB Presentation Deck](docs/presentation_ARB.md) (For CISO / Enterprise Architects)
- 📊 **Change Advisory Board:** [CAB Presentation Deck](docs/presentation_CAB.md) (For SREs / Release Managers)
- 💼 **Sales Engineering:** [Proof of Concept (PoC) Guide](docs/presales_PoC.md) (Live Demo Guide)
- 💼 **Commercial Presales:** [Request for Proposal (RFP) Response](docs/presales_RFP.md) (Vendor Capability Matrix)

---

## 6. Installation & Initialization

1. Clone the repository and install the NPM Workspaces:
   ```bash
   git clone https://github.com/COPUR/redbank-agentive-framework.git
   cd redbank-agentive-framework
   npm install
   npm run build
   ```
2. The framework relies heavily on `tsx` for execution. Execute any Agent locally:
   ```bash
   npx tsx apps/agent4-governor/src/index.ts
   ```

---

## 7. C4 Architectural Diagrams (Rendered)

To visualize the system across different layers of abstraction, below are the rendered C4 System diagrams representing the Monorepo architecture.

### 7.1 System Context Diagram (Level 1)
Illustrates how the RedBank Agentive Framework sits at the center of the enterprise, interacting with human product owners, identity providers, and local AI engines.

![System Context Diagram](docs/c4_context.svg)

### 7.2 Container Diagram (Level 2)
Illustrates the Zero-Trust VPC network boundaries, the Stateful Temporal Actor model, and the Compute-Aware AI infrastructure.

![Container Diagram](docs/c4_container.svg)

### 7.3 Component Diagram (Level 3)
Illustrates the exact internal execution flow inside a Node.js Agent Pod (The Deterministic Sandwich Pattern).

![Component Diagram](docs/c4_component.svg)
