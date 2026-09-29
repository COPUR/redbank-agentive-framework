# ADR 0005 — Hexagonal core with explicit mock and live modes

**Status:** Accepted · **Date:** 2026-09-28

## Context

Version 2.0.0 demonstrated the architecture with hard-coded responses inside the shared client
(`prompt.includes('CMDB')`), `setTimeout` approvals and log-only integrations. That made the demos convincing
and the code untestable, and it blurred the line between what existed and what was described. The
development environment also has no access to the real systems (GPU, Slack, Kafka, Kubernetes).

## Decision

`@redbank/shared-core` and `@redbank/security-lib` are organised as ports (interfaces the core needs) and
adapters (implementations). Every port has at least one in-process adapter for **mock mode** and, where the
integration exists, a live adapter. `createRuntime()` / `createSecurityRuntime()` select adapters from
`REDBANK_MODE` and configuration and log which adapter backs each port. Rules for adapters:

1. Mock adapters behave like the real ones at the contract level and drive the same code paths (the
   scripted provider returns text that is parsed and validated exactly like a model response, and can be
   scripted to fail so the recovery loop is exercised).
2. Anything a mock or placeholder produces is labelled: approval evidence is `mock`/unverified, containment
   steps are `simulated` or `skipped`, cost usage is `estimated`.
3. Live mode never silently degrades to something unsafe: without Slack it waits for a verified callback;
   without containment adapters it reports `skipped`; it warns about every fallback at start-up.
4. Fixtures belong to the agent that uses them (`fixtures.ts`), not to the shared client.
5. The core adds no dependency beyond Zod and Node built-ins; drivers (database pools, Kafka clients) are
   injected by the application that owns them.

## Consequences

* The whole system runs and is tested offline; CI needs no secrets or infrastructure.
* Adding a real integration is one adapter plus one line in the composition root.
* Slightly more code than a hard-wired implementation; the tests and the status document keep it honest.
