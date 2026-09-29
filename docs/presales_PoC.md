# Proof of Concept (PoC) Guide: RedBank Agentive Framework

**Audience:** Prospective clients, sales engineers, technical evaluators.
**Purpose:** A step-by-step guide to cloning, running and demonstrating the framework live, and to turning the
demonstration into measured PoC results.

---

## 1. Environment setup

### 1.1 Prerequisites

- Node.js 22 (LTS) and npm 10.
- Nothing else for the demonstrations: the framework runs in **mock mode** by default, in which every external
  boundary (inference, embeddings, approvals, events, containment) is served by an in-process adapter. There is
  no "if offline" fallback — the mode is explicit and printed at start-up, so the audience always knows which
  adapters they are watching.
- For the **live** demonstrations (optional, day 2 of a PoC): an OpenAI-compatible inference endpoint (vLLM)
  inside the client's network, optionally a Slack workspace and PostgreSQL with pgvector. See
  [CONFIGURATION.md](CONFIGURATION.md).

### 1.2 Installation

```bash
git clone https://github.com/COPUR/redbank-agentive-framework.git
cd redbank-agentive-framework
npm install
npm test            # builds everything and runs the test suite (124 tests) — a good first "it works" moment
```

---

## 2. Executing the demonstrations

Every agent prints which adapters it is using, each inference call with its cost, and a FinOps summary at the
end. Encourage the audience to read the log: it *is* the audit trail.

### Demo 1: PII never reaches the model, and the model is not trusted blindly (Agent 1)

**Command:** `node apps/agent1-ingestion/dist/main.js`
**What to highlight:**

- The webhook contains an e-mail address, a card number and an IBAN; the `[Pre-Process]` line reports them as
  redacted (`IBANx1,PANx1,EMAILx1`) before the prompt is built. Card numbers are checksum-validated, so ticket
  numbers and timestamps are not mangled.
- The first model answer is deliberately malformed in the fixture; watch the `[Recovery Loop]` amend the prompt
  with the parser error and succeed on attempt 2 — both attempts are priced.
- The agent maps the requirement to a BIAN service domain and produces a `VERIFIED` Requirements Traceability
  Matrix row linked to PCI-DSS v4 requirements.
- **Value:** the RTM step is automated end to end. Measure the reduction in manual traceability effort in the
  client's own backlog during the PoC rather than quoting a figure.

### Demo 2: Compute-aware routing (Agent 2)

**Command:** `node apps/agent2-topographer/dist/main.js`
**What to highlight:**

- Extraction goes to the SLM tier (`[Compute-Aware Router] Routing 'TopologyExtraction' to the SLM tier`,
  a few cents), reasoning to the LLM tier. The FinOps lines show the difference.
- The generated DDL isolates a CDE bounded context that stores card tokens only.

### Demo 3: The compliance hard stop and autonomous containment (Agent 3)

**Command:** `node apps/agent3-scoper/dist/main.js`
**What to highlight:**

- A compliant LLD passes. A second LLD reads the CDE directly without FAPI 2.0: a *deterministic* rule flags
  it before the model is even asked — a model verdict cannot talk the framework out of a coded rule.
- The Targeted Risk Analysis (`TRA-PCI-v4-012`) names the requirement violated and the remediation, and the
  pipeline is halted.
- Because the violation is CRITICAL and attributable to an agent identity, the kill switch runs all four
  containment steps and prints an incident report. In mock mode the adapters are simulated and say so; in live
  mode without Istio/Kubernetes adapters the report says `skipped` — it never claims what it did not do.
- **Value:** violations are stopped deterministically before GitOps, with evidence an auditor can read.

### Demo 4: FinOps and human-in-the-loop (Agent 4)

**Command:** `node apps/agent4-governor/dist/main.js`
**What to highlight:**

- The model first returns a score outside the 1–3 contract; the recovery loop rejects it with the exact field
  (`customBuild.sovereignty: Invalid value; expected one of 1 | 2 | 3`) and gets a valid answer.
- The decision matrix (ARB weights) recommends a custom build (2.75 vs 1.70); the risk classification makes it
  HIGH; execution suspends on `[HITL INTERCEPT]`.
- The approval arrives after the configured mock delay and is labelled **mock, unverified**. In live mode the
  same line reads `slack-signature, verified` because the human clicked a button in Slack and the gateway
  verified the signature.
- **Value:** complete cost transparency per decision and guaranteed human authority on high-risk paths.

### Demo 5: Zero-Trust ingress (Agent Gateway)

**Command:** `node apps/agent-gateway/dist/main.js`
**What to highlight:** four requests are replayed against the running server — a benign intent with a valid
DPoP proof (202), a prompt injection with a valid proof (403, dropped by the prompt firewall), a proof bound to
another URL (401) and no proof (401). Authentication and cognitive security are both enforced before any agent
sees a byte.

### Demo 6: Durable workflows (Orchestrator)

**Command:** `node apps/temporal-orchestrator/dist/main.js`
**What to highlight:** the `Provision_Sovereign_Ledger` workflow runs two steps, suspends for CAB approval and
persists its state to a file; the demo then throws the runtime away, builds a new one and resumes the workflow
from disk after the approval, running the remaining steps (topology, compliance scan, GitOps). It then starts
`Develop_Estate`: one child workflow per bounded context, each with its own CAB gate, gathered back into a
summary when the last child finishes. This is the behaviour Temporal.io provides at scale; the target runtime
is on the roadmap.

### Demo 7: Domain agents develop microservices

**Command:** `GENERATED_DIR=.generated node apps/domain-agent/dist/main.js`
**What to highlight:** seven domain agents (accounts, cards, payments, lending, customer, ledger, open
finance) each design a service for a bounded context and scaffold it into `.generated/<service>/`. Open
`.generated/cards-card-authorisation/README.md`: the model proposed storing a CVV and a clear PAN; the domain
policy removed the CVV (PCI-DSS v4 3.3.1), tokenised the PAN, encrypted the other restricted fields and rated
the change CRITICAL — every adjustment is listed for the reviewers. Open `ledger-postings/openapi.yaml`: the
model asked for an external API; the ledger policy kept it inside the mesh. Each scaffold compiles and its
contract tests pass (`npm install && npm test` inside the directory).

### Demo 8: The fleet as services

**Command:** `docker compose up` (fifteen containers, mock mode), then `http://localhost:8083`
**What to highlight:** the same scenarios driven through the gateway over real HTTP: an intent becomes a
workflow on the orchestrator, agents execute activities on their own workers, the CAB approval arrives as a
Slack-signed callback — or is taken in the **console**, where the reviewer sees the design, the regulatory
verdict and the build-vs-buy matrix behind the gate — and the console's observation view folds `/metrics`
from every service into request counts, inference costs and latency per tier, cache hits, escalations,
grounding rejections, activity durations and workflow transitions. `tools/e2e` runs this fleet in one process
as a test.

---

## 3. From demonstration to PoC results

Suggested PoC measurements (two to four weeks, client data, live mode):

| Question | How to measure |
| :-- | :-- |
| Does the model classify the client's requirements correctly? | Run Agent 1 on 50 historical tickets; compare `inferredDomain` with the architect's labels; report agreement and `NEEDS_REVIEW` rate. |
| How often does the recovery loop fire, and does it converge? | `attempts` distribution from the logs across the run. |
| What does inference cost per decision? | FinOps totals per agent from the run summaries; cache hit rate after the second day. |
| Are compliance violations caught? | Seed known-bad LLDs among real ones; report detection by rule vs. by model. |
| Is the human loop acceptable to the CAB? | Time-to-decision from Slack timestamps; number of denials with comments. |

## 4. The takeaway

The RedBank framework is not a chatbot. It is a deterministic engineering harness around locally hosted models:
models produce validated data, code makes decisions, humans keep authority over the risky ones, and every step
leaves an audit trail with a price on it. What is real today and what is on the roadmap is documented
capability by capability in [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md); bring that page to the
client's architects.
