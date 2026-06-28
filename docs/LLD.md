# Low-Level Design (LLD)

## 1. Introduction
This document details the code-level implementation schemas, execution patterns, and resiliency loops operating within the `apps/` and `packages/` Monorepo boundaries.

## 2. The AI-Native Execution Pattern
Every Agent Microservice strictly adheres to the cognitive execution pattern inside its `index.ts`:

1. **Top Bread (Pre-Processing & Caching):** The Agent's Node.js harness gathers context and passes it through `Sanitizer.maskPii()`. It then implicitly checks the `SemanticCache`. If a vector match is found, execution skips to step 3.
2. **The Meat (Compute-Aware Inference):** The sanitized context is passed to the localized `vLLMClient`. The client dynamically invokes `askSLM()` (cheap extraction) or `askLLM()` (heavy reasoning) based on the task requirements.
3. **Bottom Bread (Post-Processing):** The structured JSON output is validated via Zod and passed to deterministic Business Logic classes (e.g., `JamaConnector`, `TraGenerator`) to execute system side effects.

### 2.1 Multi-Agent Component Integration (Level 3)
![Component Diagram](c4_component.svg)

## 3. Human-In-The-Loop (HITL) & Stateful Orchestration
Certain architectural decisions (e.g., approving a multi-million dollar Custom Build) are too critical for fully autonomous execution.

We utilize **Temporal.io** to manage stateful workflows. When an agent invokes the `HitlManager`, Temporal durably persists the workflow state to disk and suspends execution. A webhook is dispatched to Slack. Once a cryptographically signed approval is received, Temporal hydrates the state and resumes the agent.

![HITL Sequence](seq_hitl.svg)

## 4. Zero-Trust Incident Response (Hardware Kill Switch)
If an agent hallucinates wildly or attempts to execute unauthorized core banking commands, the framework triggers an automated Incident Response.

The `KillSwitch` service autonomously severs the rogue agent by:
1. Revoking its SPIFFE identity via the Istio Service Mesh.
2. Scaling its Kubernetes pod down to zero.
3. Force-closing its Kafka Event Backbone connections.

![Kill Switch Sequence](seq_killswitch.svg)

## 5. Automated Error Recovery (Self-Healing)
LLMs are inherently non-deterministic. If the `vLLMClient` returns malformed JSON, the `Zod` schema will throw a `SyntaxError`. The Node.js client automatically catches this crash, amends the prompt with the exact Error Stack Trace, and retries the inference up to `maxRetries=3`.
