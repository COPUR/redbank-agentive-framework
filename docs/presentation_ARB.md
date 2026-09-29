# Architecture Review Board (ARB) Presentation Deck

**Audience:** Chief Information Security Officer (CISO), Enterprise Architects, Chief Data Officer.
**Objective:** Secure architectural sign-off by demonstrating regulatory alignment, Zero-Trust boundaries and
AI-native isolation — and by stating precisely what is implemented today.

---

## Slide 1: Executive summary

**Title:** The Sovereign AI Framework: innovation without compromise

- **The challenge:** public AI APIs conflict with CBUAE data-residency obligations and expose PII to multi-tenant
  services.
- **The solution:** a VPC-bound, AI-native framework in which locally hosted models produce only validated data,
  code makes decisions, and durable workflows keep humans in charge of high-risk changes.
- **The result:** data sovereignty by construction, Zero-Trust ingress, deterministic compliance enforcement,
  and cost transparency per decision.

---

## Slide 2: Cognitive threats stopped at the edge

**Title:** Zero-Trust ingress and the prompt firewall

- **Problem:** prompt injection, system-prompt exfiltration, jailbreaks and stored XSS aimed at downstream tools.
- **Authentication:** every request carries a DPoP proof (RFC 9449) bound to the method and URL, replay-protected;
  the caller's key thumbprint identifies it. Consistent with the FAPI 2.0 profile referenced by CBUAE's
  open-finance standard.
- **Inspection:** deterministic heuristics on every payload, then a Llama Guard 3 classifier on a dedicated
  `guard` tier; the guard fails closed. Dropped payloads never reach the agent fleet.

---

## Slide 3: Ironclad data protection (PCI-DSS v4, CBUAE)

**Title:** No egress, no PII in prompts, contained agents

- **No egress:** inference runs on vLLM in an air-gapped GPU subnet with no internet gateway; the framework has
  no adapter for any SaaS model.
- **PII scrubbing:** card numbers (checksum-validated), IBANs, Emirates IDs and e-mail addresses are masked before
  the prompt is built and before the log line is written; findings are recorded for audit.
- **Kill switch:** a CRITICAL violation attributable to an agent identity triggers identity revocation (Istio /
  SPIFFE), scale-to-zero, event severing and memory freeze — with an incident report that only claims what the
  adapters actually did.

---

## Slide 4: Overcoming thermodynamic limits

**Title:** Scalable AI compute

- **The challenge:** waking a 70B model for simple extraction is wasteful; repeated intents are common.
- **Compute-aware routing:** three tiers — safety classifier, 8B instruct model for extraction, 70B instruct model
  for reasoning — chosen per task and priced per call.
- **Semantic caching:** repeated intents (exact or semantically similar, within the same contract namespace) are
  served from pgvector without touching the GPU; cache hits report the cost avoided.

---

## Slide 5: Enforcing enterprise strategy (Build vs. Buy)

**Title:** Deterministic governance

- Agent 4 scores options with the ARB-ratified weights — **Sovereignty 30 %, SLA 25 %, TCO 25 %,
  Customisation 20 %** — in code, with tests pinning the outcome.
- The model supplies an assessment; the matrix decides; HIGH/CRITICAL builds suspend for a verified human
  approval before anything reaches GitOps.
- Non-compliant SaaS alternatives are rejected before procurement.

---

## Slide 6: What is implemented today

**Title:** Reference implementation, version 2.4.0

- Implemented and tested (277 tests, offline CI, end-to-end fleet over HTTP): cognitive core with Zod
  contracts, grounding (hallucination detection against the request, the ubiquitous language and the
  regulatory corpus) and self-healing retries, a per-domain ubiquitous language embedded in a vector index
  and matched to every request, a local-first cascade with an opt-in cloud tier, semantic cache (in-memory
  and pgvector, exact-only for control decisions), FinOps ledger and Prometheus metrics, HITL with
  Slack-signed approvals and configurable risk threshold, PII sanitiser, prompt firewall, DPoP verification,
  the rate-limited, OpenAPI-described gateway with multimodal attachments, the durable workflow runtime with
  its API, retries and child workflows, the five governance agents as activity workers (Jira webhook and
  CDC ingress), and seven domain developer agents that design and scaffold microservices under their
  domain's policy and open pull requests.
- Live integrations behind existing ports: vLLM/SGLang, PostgreSQL + pgvector (opened from `DATABASE_URL`),
  Slack, Jama, Jira, GitHub, Kafka REST proxy, Kubernetes/Istio containment. Compose runs the fleet;
  Kustomize manifests, ArgoCD applications and External Secrets for the cluster.
- Roadmap: Temporal.io runtime, native Kafka client, the VPC/EKS/RDS/MSK infrastructure, tuning of the
  vocabulary thresholds against the production embedding model.
- Detail: `docs/IMPLEMENTATION_STATUS.md`.

---

## Slide 7: Approval and next steps

**Title:** Requesting ARB ratification

- The framework is designed to align with TOGAF/BDAT layering and CBUAE mandates; alignment evidence is the
  rule catalogue, the decision weights and the data-flow boundaries in the HLD.
- **Ask:** ratification of the target architecture, of the domain catalogue (the seven domains and their
  policies) and of the roadmap order (inference → fleet in serve mode → approvals → integrations →
  containment rehearsal → Temporal), and approval to proceed to the Change Advisory Board for a mock-mode
  deployment followed by a live-mode pilot.
