# Request for Proposal (RFP) Response Matrix

**Product:** RedBank Agentive-Architecture-Framework (version 2.4.0)
**Target market:** Tier-1 financial institutions, central banks, government entities.

---

## Executive positioning

Generic SaaS AI offerings provide impressive generation capabilities, but they process data outside the
institution's control and execute nothing under the institution's rules. Sovereign nations and Tier-1 banks
need the opposite: models that run inside the perimeter and a harness that decides what a model may and may
not do.

The RedBank Agentive Framework is a **deterministic enterprise harness** around locally hosted models. It brings
the AI to the data, constrains every model interaction to a validated contract, and keeps humans in the loop
where the risk demands it.

## Core differentiators (RFP matrix)

| Enterprise requirement | Generic SaaS AI | RedBank Agentive Framework | Status (2.4.0) |
| :-- | :-- | :-- | :-- |
| **Data residency (CBUAE)** | Data processed in US/EU regions. | **Sovereign by construction.** The only inference adapter speaks to an OpenAI-compatible endpoint (vLLM) on a private address; models run on GPU nodes in an air-gapped subnet inside the client's VPC. No SaaS model adapter exists. | Adapter implemented; infrastructure provisioning is the deployment project's scope. |
| **Data privacy (Zero Trust)** | Contractual promises that prompts are not used for training. | **Enforced in code.** `@redbank/security-lib` masks card numbers (checksum-validated), IBANs, Emirates IDs and e-mail addresses before any prompt is built and before any log line is written; tests prove that fixture PII never reaches a model. | Implemented and tested. |
| **Execution safety** | Non-deterministic; can generate and execute hallucinated code. | **The Deterministic Sandwich.** A model only returns JSON that satisfies a Zod contract; rejected output triggers a bounded self-healing retry; only validated objects reach business code, which owns every rule and side effect. | Implemented and tested. |
| **Financial accountability** | Black-box subscriptions with unpredictable spikes. | **Built-in FinOps.** `CostLedger` attributes an estimated USD cost to every inference per agent and tier, records cache savings, and prints a summary per run. | Implemented; Prometheus `/metrics` on every service. |
| **Compliance and traceability** | External auditors review AI-generated artefacts manually. | **Automated TRAs and RTMs.** Agent 3 produces Targeted Risk Analyses from a coded rule catalogue mapped to PCI-DSS v4 / CBUAE references and halts the pipeline; Agent 1 produces Requirements Traceability Matrix rows. | Implemented; Jama and Jira REST adapters selected in live mode when configured. |
| **Human-in-the-loop** | AI acts autonomously or through a chat window. | **Orchestrated HITL.** HIGH/CRITICAL decisions suspend until a human approves through a verified channel: Slack interactions are verified by HMAC signature at the gateway, manual decisions by DPoP proof, and the console — behind the bank's identity-aware proxy — shows the reviewer the evidence of the earlier steps (design, regulatory verdict, build-vs-buy, ungrounded vocabulary) and records the decision with `console-sso` evidence; every decision records its evidence. | Implemented and tested; Temporal.io as the durable runtime is on the roadmap (interim durable runtime shipped). |
| **Ingress security** | API keys. | **DPoP proof-of-possession (RFC 9449)** on every request plus a layered prompt firewall (deterministic heuristics, then a Llama Guard classifier). | Implemented and tested. |
| **Incident response** | Manual. | **Autonomous kill switch** for a rogue agent: revoke mesh identity, scale to zero, sever events, freeze memory, with an incident report that only claims what the adapters did. | Implemented; Istio, Kubernetes, Kafka REST and pgvector adapters where configured (rehearse before arming). |

## Strategic value proposition

Institutions adopting the framework can put language models to work on architecture, compliance and delivery
governance without weakening a single regulatory obligation: the harness enforces governance deterministically
(Build-vs-Buy matrices with board-ratified weights, Technical Debt Indexes, compliance rule catalogues) while
keeping high-risk changes behind durable, human-approved workflows. Velocity gains are real but should be
measured in the client's PoC (see [presales_PoC.md](presales_PoC.md)); the framework does not quote a
percentage it has not measured.

| **Microservice development** | Code assistants generate files with no policy attached. | **Domain developer agents.** One agent per core-banking domain designs a service (model), repairs it against the domain's regulatory policy (code: PAN tokenised, sensitive authentication data never stored, exposure and residency enforced) and generates a reviewable scaffold with its security posture, contracts, migration, tests and deployment; Agent 3 scans every design and the CAB approves it before generation. | Implemented; generated services compile and pass their tests; Git provider integration is on the roadmap. |

**Bottom line:** the power of generative AI with the safety of a hardened banking core — and a public,
capability-by-capability statement of what is delivered today ([IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)).
