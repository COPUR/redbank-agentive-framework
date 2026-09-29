# ADR 0014 — A human console that derives its queue and borrows its identity

**Status:** Accepted · **Date:** 2026-09-29 · Extends ADR 0004 and ADR 0006

## Context

Every decision the fleet defers to a person — a CAB gate, the review of vocabulary the model used outside the
ubiquitous language, the assignment of bounded contexts to owning domains — is a *suspended workflow* (ADR
0004). Until now the only channels for the decision were a Slack interaction (signed) and a DPoP-authenticated
callback from an allow-listed key (ADR 0006). Neither shows the reviewer what the earlier steps produced: the
design and the policy's adjustments to it, the regulatory verdict, the build-vs-buy matrix, the terms the
model invented and the nearest known ones. Reviewers were deciding from a one-line context string, and the
fleet's health — inference per tier, cost, cache, escalations, grounding rejections, stuck workflows — was
visible only to whoever ran a Prometheus query.

Two shortcuts were tempting and are rejected here: a console that keeps its own list of pending approvals
(a second store that can disagree with the orchestrator), and a console that authenticates people itself
(one more password prompt for the bank's identity team to govern, and a token in the browser).

## Decision

### 1. The queue is derived, never stored

The console (`apps/console-ui`) reads the orchestrator's workflows and *shapes* every workflow suspended on
`awaiting: { type: 'approval' }` into a queue entry: the kind (`cab-gate`, `grounding-review`,
`domain-assignment`) from the structured `awaiting.metadata` the workflows now carry, the subject, the risk,
the requester, and — from the outputs of the steps that ran before the gate — the evidence a reviewer needs
(`designService.blueprint`, `scanDesign.verdict`, `evaluateBuildVsBuy.matrix`, `assessTechDebt.debt`, the
ungrounded terms with the closest canonical term, `proposeTopology.boundedContexts`). A decision is delivered
to the orchestrator's `POST /v1/approvals/:id` and recorded by the orchestrator in the workflow's outputs; the
console's "recent decisions" is read back from there. If the console disappears, nothing is lost; if it is
wrong, the orchestrator's state is what counts.

The observation view follows the same rule: one scrape of every service's `/healthz` and `/metrics` at
request time, folded into figures. Prometheus keeps the history; the console shows *now*.

### 2. Identity comes from the ingress, evidence says so

The console is a backend-for-frontend. The process holds the internal service token (ADR 0008) and the
fleet's addresses; the browser receives a static page and talks only to the console, with the same-origin
header (`x-requested-with: console`) required on every state-changing route. The console never authenticates
humans. The bank's identity-aware proxy (OIDC at the Istio ingress gateway) does, and forwards the identity in
`CONSOLE_USER_HEADER`. The mesh policy makes that proxy the console's *only* caller, so the header cannot be
forged from inside the cluster, and `CONSOLE_TRUST_PROXY_AUTH=true` (the live overlay) turns the header into
a verified identity: the decision reaches the orchestrator as `approver: console:<user>` with evidence
`{ type: 'console-sso', verified: true }`, a fifth evidence type beside `mock`, `policy`, `slack-signature`
and `manual-callback`. Anywhere else — a developer's laptop, the mock overlay, a misconfigured deployment —
the header is a label, the evidence is *unverified*, and the rule of ADR 0004 applies unchanged: a live
orchestrator converts an unverified approval into a denial. The safe failure of a misconfigured console is a
refused change, never an unattributed one.

### 3. The console may only do what a reviewer does

The Istio allow-list gives the console's service account exactly four operations on the orchestrator —
list and read workflows, deliver an approval, recover a RUNNING workflow — and `GET /healthz`, `GET /metrics`
on every service. It cannot start a workflow (that is the gateway's, behind DPoP) and it cannot reach the
agents' activity endpoints. The default-deny NetworkPolicies say the same at layer 3.

### 4. The page is plain

The page is dependency-free HTML, CSS and JavaScript served by the console process itself (no bundler, no
framework, no CDN — the cluster has no internet gateway). Values from the API reach the DOM through
`textContent`, charts are inline SVG drawn at the figure's real width with one colour per series and status
colours reserved for states (always with an icon and a label), every chart has a table view, and light and
dark modes are both selected palettes rather than an inversion.

## Consequences

* A reviewer decides with the evidence in front of them, and the decision is attributable to a person through
  the bank's own identity provider — without the framework growing an identity subsystem.
* The orchestrator's state carries a little more (`agentId`, `requestedAt`, structured `metadata` on
  `awaiting`) so the console can classify without parsing prose; older orchestrators are still readable
  (the context prefix is the fallback).
* Trusting the proxy header is a deployment decision that must be paired with the mesh policy; the console
  warns at start-up when it serves in live mode without it, and the page says in its banner which of the two
  regimes it is in.
* The observation view is not a monitoring system: lifetime counters since each process started, no history,
  no alerting. Grafana on the same `/metrics` (the `PodMonitor` scrapes the console too) remains the
  operator's tool; the console is the reviewer's.

**Governance.** `apps/console-ui/src/server.test.ts` pins that state changes without the same-origin header
are refused, that decisions carry `console-sso` evidence verified only under `trustProxyAuth`, that the
identity is refused when the proxy header is missing in that regime, that an orchestrator outage surfaces
as `502 ORCHESTRATOR_UNAVAILABLE`, and that the static server never serves files without a known type nor
lets a path escape the directory; `approvals.test.ts` pins the derivation of every kind and the
`<context>=<domain>` comment contract with `fleet.assignDomains`; the fitness functions of
`tools/e2e/src/fitness.test.ts` (dependency rule, no direct provider calls in apps) apply to the console
like to every app.
