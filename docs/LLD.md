# Low-Level Design (LLD)

## 1. Introduction
This document details the code-level implementation schemas, execution patterns, and resiliency loops operating within the `apps/` and `packages/` Monorepo boundaries.

## 2. The Deterministic Sandwich Pattern
Every Agent Microservice strictly adheres to the Sandwich execution pattern inside its `index.ts`:

1. **Top Bread (Pre-Processing):** The Agent's Node.js harness gathers context (e.g., from Kafka or Webhooks) and passes it through `Sanitizer.maskPii()` in `@redbank/security-lib`. All 16-digit PANs and PII are scrubbed.
2. **The Meat (LLM Inference):** The sanitized context is passed to the localized `vLLMClient`.
3. **Bottom Bread (Post-Processing):** The structured JSON output is validated via Zod and passed to deterministic Business Logic classes (e.g., `JamaConnector`, `TraGenerator`) to execute system side effects.

### 2.1 Multi-Agent Component Integration (Level 3)
![Component Diagram](c4_component.svg)

## 3. Automated Error Recovery (Self-Healing)
LLMs are inherently non-deterministic. If the `vLLMClient` returns malformed JSON, the `Zod` schema will throw a `SyntaxError`. The Node.js client automatically catches this crash, amends the prompt with the exact Error Stack Trace, and retries the inference up to `maxRetries=3`.

![Error Recovery Sequence](seq_recovery.svg)

## 4. Human-In-The-Loop (HITL) Intercepts
Certain architectural decisions (e.g., approving a multi-million dollar Custom Build over a SaaS platform, or halting a CI/CD pipeline) are too critical for fully autonomous execution.

The `@redbank/shared-core` package provides a `HitlManager`. When invoked by an Agent, it explicitly suspends the Node.js event loop, dispatches an approval payload to an external Webhook (Slack/Jira), and yields execution only upon receiving a cryptographically signed approval callback.

![HITL Sequence](seq_hitl.svg)

## 5. Distributed SAGA Orchestration
The `api-gateway` produces `TxStarted` events to Kafka (`AWS MSK`). The `saga-orchestrator` consumes these events, utilizing Optimistic Concurrency Control (OCC) to place pessimistic state-locks (`PENDING`, `COMMITTED`, `ROLLED_BACK`). This guarantees that late-arriving rollback events do not corrupt Core Banking ledgers.
