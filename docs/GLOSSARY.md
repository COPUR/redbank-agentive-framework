# Glossary

| Term | Meaning in this repository |
| :-- | :-- |
| **Activity** | A unit of side-effecting work inside a workflow (Temporal terminology). Here: a named async function (`<worker>.<operation>`) executed through an `ActivityExecutor` — in-process or on an agent worker over HTTP; may complete, halt or suspend. |
| **Adapter** | A concrete implementation of a port (e.g. `OpenAiCompatibleLlmProvider`, `PgVectorCacheStore`). Mock adapters run in-process; live adapters talk to real systems. |
| **Agent** | A bounded specialisation implemented as a class with injected dependencies and a `run()`/`handle()` entry, exposed as named activities; deployed as its own pod (worker). |
| **Activity worker / serve mode** | An agent process started with `AGENT_MODE=serve`: it serves its activities at `POST /v1/activities/:name` instead of running its demo scenario. |
| **Blueprint (service)** | A domain agent's design after the domain policy: the repaired `ServiceDesign`, the adjustments made, the risk level, PCI scope, regulations and a fingerprint. What the CAB approves and the generator consumes. |
| **ARB** | Architecture Review Board. Approves architecture; owns the Build-vs-Buy weights (Sovereignty 30 %, SLA 25 %, TCO 25 %, Customisation 20 %). |
| **ath** | DPoP claim: base64url(SHA-256(access token)), binding a proof to a specific access token. |
| **BDAT** | Business, Data, Application, Technology — the TOGAF architecture layering used to name the agents' domains. |
| **BIAN** | Banking Industry Architecture Network service-domain model; Agent 1 maps requirements to BIAN service domains. |
| **Bounded specialisation** | The framework's adaptation of DDD's bounded context to agents: the decision limits of one agent. |
| **CAB** | Change Advisory Board. Approves deployments; the target of HITL requests for high-risk changes. |
| **CBUAE** | Central Bank of the UAE; source of data-residency, consumer-protection and open-finance obligations. |
| **CDC** | Change data capture; CMDB change events consumed by Agent 5. |
| **CDE** | Cardholder Data Environment (PCI-DSS). Contexts flagged `isCde` store card *tokens* only. |
| **Child workflow** | A workflow instance started by a step of another workflow (`parent` recorded); the parent suspends on `awaiting: children` and resumes when every child has reached a terminal state. |
| **CMDB** | Configuration Management Database; source of estate inventory and change events. |
| **CognitiveClient** | The class implementing the Deterministic Sandwich's inference step: cache → tier → JSON-schema prompt → Zod validation → self-healing retry. Formerly `vLLMClient`. |
| **Compute-aware routing** | Sending a task to the cheapest tier that can do it: `guard` (safety classifier), `slm` (8B instruct), `llm` (70B instruct). |
| **Deterministic Sandwich** | Deterministic pre-processing (validation, PII masking) → model produces only Zod-validated JSON → deterministic post-processing executes rules and side effects. |
| **Domain (catalogue)** | One of the seven core-banking domains (`accounts`, `cards`, `payments`, `lending`, `customer`, `ledger`, `open-finance`) with its policy profile; each has a domain developer agent. |
| **Domain policy** | Deterministic rules applied to a model-proposed service design: forbidden fields removed, sensitive fields protected, exposure and residency enforced, risk classified; every change recorded as an adjustment. |
| **DORA (agent name)** | Agent 5 is the "DORA auditor" in the DevOps Research & Assessment sense (delivery health, technical debt). It is unrelated to the EU Digital Operational Resilience Act, which is also abbreviated DORA. |
| **DPoP** | Demonstrating Proof of Possession (RFC 9449): per-request JWT proving possession of the caller's key, bound to method and URL, replay-protected. |
| **Exact-only cache** | `cache: 'exact'`: reuse a cached answer only for the identical prompt, never for a similar one; used for control decisions (verdicts, designs). |
| **Evidence (approval)** | Metadata on every `ApprovalDecision`: `mock`, `policy`, `slack-signature` or `manual-callback`, with `verified` true only for cryptographically verified channels. |
| **FAPI 2.0** | Financial-grade API security profile (OpenID Foundation); requires sender-constrained tokens (DPoP or mTLS). Referenced by CBUAE's open-finance API standard. |
| **FinOps ledger** | `CostLedger`: attributes an estimated USD cost per inference to an agent and tier; records savings on cache hits. |
| **Guard tier** | Model tier reserved for safety classification (Llama Guard 3 8B). Never used for extraction or reasoning. |
| **HITL** | Human-in-the-loop: suspending an automated decision until a human approves or denies through a verified channel. |
| **htm / htu** | DPoP claims: HTTP method and URL (without query/fragment) the proof is bound to. |
| **Intent** | A request to the framework expressed as a goal (`Provision_Sovereign_Ledger`) rather than an API call; accepted by the gateway, executed as a workflow. |
| **jkt** | JWK thumbprint (RFC 7638) of a DPoP key; identifies the caller's key. |
| **jti** | JWT id; unique per DPoP proof, used for replay protection. |
| **Kill switch** | Autonomous containment of a rogue agent: revoke identity, scale to zero, sever events, freeze memory; produces an incident report. |
| **Live mode** | `REDBANK_MODE=live`: real adapters where they exist, safe fallbacks where they do not. |
| **LLD** | Low-level design (a document submitted for compliance review by Agent 3), and also the title of this repository's code-level design document. |
| **Mock mode** | `REDBANK_MODE=mock`: fully offline; scripted inference fixtures, in-memory stores, auto-approval labelled unverified, simulated containment. |
| **Namespace (cache)** | `${agentId}:${schemaName}:${tier}:${contractHash}`; a cached response is never reused outside it. |
| **Namespace (activity)** | The worker part of an activity name (`agent4` in `agent4.assess`, `cards` in `cards.designService`); `AGENT_ENDPOINTS` maps namespaces to workers. |
| **Notifier (approval)** | The "ask without waiting" half of HITL: tells humans a decision is needed (Slack, log) while the durable workflow stays suspended. |
| **PAN** | Primary Account Number (card number). Masked when Luhn-valid or formatted 4-4-4-4; never stored, only tokens. |
| **pgvector** | PostgreSQL extension for vector similarity; backs the semantic cache and the regulatory corpus. |
| **Port** | An interface the core depends on (`LlmProvider`, `SemanticCacheStore`, `ApprovalGateway`, `ApprovalNotifier`, `EventBus`, `IntentDispatcher`, `ActivityExecutor`, kill-switch ports). |
| **Scaffold** | The generated, reviewable starting point of a microservice: contracts, migration, TypeScript skeleton, tests, Dockerfile, CI and Kustomize, plus a manifest with a hash per file and the design fingerprint. |
| **Service token** | `INTERNAL_SERVICE_TOKEN`: shared bearer token on every internal call (gateway → orchestrator → agents); defence in depth next to Istio mTLS. |
| **Prompt guard / prompt firewall / streaming DLP** | Inspection of ingress payloads for prompt injection, exfiltration, jailbreaks, XSS and encoded payloads before they reach an agent. |
| **RTM** | Requirements Traceability Matrix: rows linking a Jira requirement to a Jama baseline and the compliance requirement it satisfies. |
| **Self-healing loop** | Retrying an inference with the rejected output and the validator's issues appended, bounded by `LLM_MAX_RETRIES`. |
| **Semantic cache** | Cache of validated model responses keyed by intent (exact hash, then embedding similarity) to bypass the GPU for repeated intents. |
| **Signal** | External input delivered to a suspended workflow: an approval decision, or a child's terminal outcome. |
| **SLM** | Small language model (≈8B parameters) used for extraction and classification. |
| **SPIFFE / SVID** | Workload identity framework and its X.509 identity documents, issued via Istio/SPIRE; the identity the kill switch revokes. |
| **TDI** | Technical Debt Index = component complexity × risk weight (Agent 5). |
| **Tech Radar** | ADOPT / TRIAL / ASSESS / HOLD rings assigned to components. |
| **Tier** | See compute-aware routing. |
| **TOGAF** | The Open Group Architecture Framework; the ADM/BDAT vocabulary used in the decks. |
| **TRA** | Targeted Risk Analysis (PCI-DSS v4 term): a structured report of a violation, its regulatory basis and remediation, produced by Agent 3. |
| **vLLM** | Inference server exposing an OpenAI-compatible API for the locally hosted models. |
| **Workflow (durable)** | A versioned sequence of steps whose state is persisted after every transition so it can suspend and resume across processes. |
| **Zod** | TypeScript schema library used for every contract: inputs, model outputs, configuration. |
