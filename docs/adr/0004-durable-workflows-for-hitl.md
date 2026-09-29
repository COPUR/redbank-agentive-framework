# ADR 0004 — Human approvals as durable workflow suspension (Temporal.io target)

**Status:** Accepted · **Date:** 2026-06-28 (documented), 2026-09-28 (interim runtime implemented)

## Context

High-risk decisions (a multi-million custom build, a production change to the cards estate) require a human
who may answer in minutes or in days. Holding a Node.js process and its memory open for that long is fragile;
losing the decision context on a restart is unacceptable.

## Decision

Long-running intents are workflows: a versioned sequence of steps whose state is persisted after every
transition. A step that needs a human returns *suspended*; the human's decision arrives as a *signal* that
resumes the workflow — in the same process or another one. The target runtime is Temporal.io (workflow =
definition, activity = agent worker, signal = approval). Until the Temporal SDK is integrated, an interim
`DurableWorkflowRuntime` implements the same model over a file-backed store; the workflow definitions and the
`Activity` contract are written so that the move is a change of runtime, not of design.

`HitlManager` decides *whether* a human is needed (risk policy) and through which channel; decisions carry
evidence so that only verified approvals can unblock a deployment.

## Consequences

* Restart/resume is demonstrated by tests and by the orchestrator demo; no approval state lives only in RAM.
* The interim runtime is single-node (one directory of JSON files); multi-node deployments need Temporal (or
  a shared store) before the orchestrator is scaled out.
* Agent code is identical in both worlds because it awaits `HitlManager`, which awaits the gateway; in
  Temporal the same wait becomes a workflow signal.
