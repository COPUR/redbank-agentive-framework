# ADR 0008 — Interim HTTP transport between gateway, orchestrator and agents, with a shared service token

**Status:** Accepted · **Date:** 2026-09-28

## Context

Until 2.1.0 the gateway recorded intents in memory and the orchestrator ran scripted stand-ins for the
agents. For the framework to be more than a set of demos, the three tiers have to talk to each other as
separate processes: the gateway must start workflows, the orchestrator must execute steps on the agents, and
a human decision arriving at the gateway must resume the right workflow. The target runtime is Temporal.io
(activities executed by agent workers, signals for approvals), but integrating the Temporal SDK is a
platform project of its own and the dependency policy of this repository (Zod only) rules it out for now.

## Decision

An interim transport over plain HTTP, built on one shared toolkit (`packages/shared-core/src/http`) so that
every service has the same request ids, body limits, error bodies and metrics:

* **Agents are workers.** `bootstrapAgent({ activities })` with `AGENT_MODE=serve` exposes an agent's
  activities at `POST /v1/activities/:name`. The activity contract (`ActivityResult`: completed, suspended,
  halted) is shared and identical in-process and over HTTP, so a Temporal worker can replace the server later.
* **The orchestrator routes by namespace.** `AGENT_ENDPOINTS` maps activity namespaces (`agent4`, `cards`, …)
  to worker URLs; `CompositeActivityExecutor` tries local handlers first, then the HTTP invoker. Remote
  failures are retried because activities are idempotent by contract; contract violations are final.
* **The gateway starts workflows and forwards decisions.** An intent becomes `POST /v1/workflows` with the
  intent name as the workflow name and `wf-<intentId>` as the id (idempotent submissions); a verified human
  decision becomes `POST /v1/approvals/:requestId`, which finds the suspended instance. The orchestrator
  answers as soon as the transition is persisted and continues in the background, so Slack's three-second
  callback window is never at risk.
* **Every internal call carries a shared service token** (`INTERNAL_SERVICE_TOKEN`, bearer, constant-time
  comparison) plus the caller's name. The token is mandatory in live mode; mock mode uses a well-known
  development token so demos and tests need no configuration. In the mesh, Istio STRICT mTLS and per-namespace
  `AuthorizationPolicy` allow-lists provide workload identity; the token is defence in depth, not the identity.

## Consequences

* The fleet runs as fourteen services (`docker compose up`) and as one process (`tools/e2e`), with the same
  code paths; the end-to-end suite exercises the transport over real sockets.
* Public callers can follow their intent (`GET /v1/workflows/:id` on the gateway) but never see step outputs;
  those stay behind the service token.
* A shared token is weaker than per-service identity: rotate it with the deployment, never log it, and treat
  the mesh policy as the primary control. Replacing the token check with SPIFFE identity verification is a
  local change in `ServiceAuth`.
* When the Temporal SDK is adopted, `HttpActivityInvoker` and the orchestrator API disappear; workflow
  definitions, local activities and agent activities stay.
