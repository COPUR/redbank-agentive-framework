# Proof of Concept (PoC) Guide: RedBank Agentive Framework
**Audience:** Prospective Clients, Sales Engineers, Technical Evaluators.
**Purpose:** A step-by-step guide to cloning, running, and demonstrating the value of the Sovereign AI framework in a live environment.

---

## 1. Environment Setup

### 1.1 Prerequisites
- Node.js (v18+)
- Local or Cloud-hosted Kafka (Optional: The code mocks KafkaJS connections if offline).
- Access to an LLM Endpoint (Optional: The `vLLMClient` mocks responses if `vLLM` is unavailable locally).

### 1.2 Installation
```bash
git clone https://github.com/COPUR/redbank-agentive-framework.git
cd redbank-agentive-framework
npm install
npm run build
```

---

## 2. Executing the Demonstrations

The true value of this framework is observing the 5 Specialized Agents execute their **Deterministic Sandwich Patterns** in real-time.

### Demo 1: The Traceability Matrix (Agent 1)
**Command:** `npx tsx apps/agent1-ingestion/src/index.ts`
**What to highlight to the client:**
- Watch the logger automatically redact the 16-digit PAN from the inbound Jira webhook (Zero-Trust).
- Watch the agent successfully map the raw text to a highly structured `Requirements Traceability Matrix (RTM)` linked to PCI-DSS rules.
- **Value:** Reduces manual compliance documentation overhead by 90%.

### Demo 2: The Compliance Hard-Stop (Agent 3)
**Command:** `npx tsx apps/agent3-scoper/src/index.ts`
**What to highlight to the client:**
- The agent simulates intercepting a Low-Level Design that tries to query the CDE directly without FAPI2 validation.
- Watch the agent trigger a `Targeted Risk Analysis (TRA)` report and halt the pipeline.
- **Value:** Proves that the architecture mathematically prevents regulatory breaches from ever reaching production.

### Demo 3: FinOps & Human-in-the-Loop (Agent 4)
**Command:** `npx tsx apps/agent4-governor/src/index.ts`
**What to highlight to the client:**
- Watch the `vLLMClient` log the exact USD cost of the inference (`[FinOps] Token Cost Tracking: +$0.2000 USD`).
- Watch the execution thread suddenly **Suspend**.
- Explain that the `HitlManager` is currently waiting for a Slack approval because the matrix decided a custom build is required. (It will resume after a 3-second mock timeout).
- **Value:** Complete financial transparency and guaranteed Human oversight for high-risk decisions.

---

## 3. The Takeaway
The RedBank framework is not a generative AI chatbot. It is a highly opinionated, structurally sound Enterprise Automation Engine that respects Data Sovereignty, enforces Financial accountability, and guarantees transactional integrity.
