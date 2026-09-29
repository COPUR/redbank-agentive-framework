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
| **Canonical term** | The established glossary term an identifier outside the ubiquitous language is closest to (by the vocabulary index); offered to the model as a correction before a human is asked. |
| **Cascade (local-first)** | The order of inference: the local tier with its retries first; only when it cannot produce a grounded, valid answer, one attempt on the optional `cloud` escalation tier (ADR 0013). |
| **Circuit breaker (inference)** | After `LLM_CIRCUIT_BREAKER_FAILURES` consecutive transport failures every inference call fails fast until `LLM_CIRCUIT_BREAKER_RESET_MS` has passed and a probe succeeds. |
| **Cloud tier** | Optional escalation tier on an external OpenAI-compatible endpoint; exists only with `CLOUD_LLM_ALLOWED=true`, receives redacted text only, never images; every use is metered and logged. |
| **CognitiveClient** | The class implementing the Deterministic Sandwich's inference step: cache → tier → prefill + JSON-schema prompt → Zod validation → grounding → self-healing retry → cascade. Formerly `vLLMClient`. |
| **Console** | `apps/console-ui`: the human surface of the fleet — the HITL approval queue (derived from the orchestrator's suspended workflows, with the evidence of the steps before each gate), the observation dashboard (one scrape of every service's `/healthz` and `/metrics`) and the workflow explorer. A backend-for-frontend that holds the service token; the browser never does. It does not authenticate people: the identity-aware proxy at the ingress does (ADR 0014). |
| **console-sso (evidence)** | The evidence type of a decision taken in the console: `verified: true` only when the console trusts the identity-aware proxy's user header (`CONSOLE_TRUST_PROXY_AUTH`); otherwise unverified, which a live orchestrator records as a denial. |
| **Compute-aware routing** | Sending a task to the cheapest tier that can do it: `guard` (safety classifier), `slm` (8B instruct), `llm` (70B instruct), `vision` (multimodal), `cloud` (escalation only). |
| **Context (request)** | Request-specific knowledge placed at the end of the system prompt, after the stable prefill — typically the vocabulary matched to this request. |
| **Dead letter** | An event whose handler threw, republished to `redbank.deadletter` with the error instead of being lost. |
| **Deterministic Sandwich** | Deterministic pre-processing (validation, PII masking) → model produces only Zod-validated JSON → deterministic post-processing executes rules and side effects. |
| **Domain (catalogue)** | One of the seven core-banking domains (`accounts`, `cards`, `payments`, `lending`, `customer`, `ledger`, `open-finance`) with its policy profile; each has a domain developer agent. |
| **Domain policy** | Deterministic rules applied to a model-proposed service design: forbidden fields removed, sensitive fields protected, exposure and residency enforced, risk classified; every change recorded as an adjustment. |
| **Engine profile** | What the inference adapter knows about the engine behind the endpoint (`INFERENCE_ENGINE`: vLLM, SGLang, generic): structured-output flags and request priorities (ADR 0012). |
| **External Secrets Operator (ESO)** | Kubernetes operator that materialises Secrets from AWS Secrets Manager; the live overlay's source of `redbank-secrets`. |
| **DORA (agent name)** | Agent 5 is the "DORA auditor" in the DevOps Research & Assessment sense (delivery health, technical debt). It is unrelated to the EU Digital Operational Resilience Act, which is also abbreviated DORA. |
| **DPoP** | Demonstrating Proof of Possession (RFC 9449): per-request JWT proving possession of the caller's key, bound to method and URL, replay-protected. |
| **Exact-only cache** | `cache: 'exact'`: reuse a cached answer only for the identical prompt, never for a similar one; used for control decisions (verdicts, designs). |
| **Evidence (approval)** | Metadata on every `ApprovalDecision`: `mock`, `policy`, `slack-signature`, `manual-callback` or `console-sso`, with `verified` true only for verified channels (a cryptographic signature, or the identity-aware proxy the console trusts). |
| **FAPI 2.0** | Financial-grade API security profile (OpenID Foundation); requires sender-constrained tokens (DPoP or mTLS). Referenced by CBUAE's open-finance API standard. |
| **FinOps ledger** | `CostLedger`: attributes an estimated USD cost per inference to an agent and tier; records savings on cache hits. |
| **Git provider** | Port through which generated scaffolds leave as pull requests: simulated (recorded) or GitHub (Git Data + Pulls API). |
| **Grounding** | Hallucination detection after Zod validation: every identifier must come from the request or the ubiquitous language, every citation must resolve, every figure must be plausible; issues feed the self-healing loop and, if they persist, a human. |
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
| **pgvector** | PostgreSQL extension for vector similarity; backs the semantic cache, the regulatory corpus and the vocabulary index. |
| **Prefill** | The stable, domain-wide prefix of every prompt (domain frame, ubiquitous language, skills), byte-identical across requests so inference engines reuse its KV cache (prefix caching). |
| **Prefix caching** | Engine-side reuse of the KV cache of a prompt prefix already computed (vLLM automatic prefix caching, SGLang RadixAttention); reported as `cached_tokens`. |
| **Priority (inference)** | `interactive` (a human is waiting) or `batch` (fan-outs, audits); passed to engines that schedule by priority. |
| **Port** | An interface the core depends on (`LlmProvider`, `SemanticCacheStore`, `ApprovalGateway`, `ApprovalNotifier`, `EventBus`, `IntentDispatcher`, `ActivityExecutor`, kill-switch ports). |
| **Scaffold** | The generated, reviewable starting point of a microservice: contracts, migration, TypeScript skeleton, tests, Dockerfile, CI and Kustomize, plus a manifest with a hash per file and the design fingerprint. |
| **Service token** | `INTERNAL_SERVICE_TOKEN`: shared bearer token on every internal call (gateway → orchestrator → agents); defence in depth next to Istio mTLS. |
| **Prompt guard / prompt firewall / streaming DLP** | Inspection of ingress payloads for prompt injection, exfiltration, jailbreaks, XSS and encoded payloads before they reach an agent. |
| **Rate limit (gateway)** | Token bucket per client — proof key, Slack channel or source address — on the `/v1` routes; `429 RATE_LIMITED` with `Retry-After` above it. |
| **RRF** | Reciprocal rank fusion: `Σ 1/(k + rank)` over several rankings (k = 60); how the vocabulary index fuses lexical and semantic results for a prompt. |
| **RTM** | Requirements Traceability Matrix: rows linking a Jira requirement to a Jama baseline and the compliance requirement it satisfies. |
| **Self-healing loop** | Retrying an inference with the rejected output and the validator's issues appended, bounded by `LLM_MAX_RETRIES`. |
| **Semantic cache** | Cache of validated model responses keyed by intent (exact hash, then embedding similarity) to bypass the GPU for repeated intents. |
| **Signal** | External input delivered to a suspended workflow: an approval decision, or a child's terminal outcome. |
| **Skill (learning / analysis)** | A prompt module applied to a domain: learning skills extract the ubiquitous language of an input; analysis skills map a bounded context (owns, upstream/downstream, invariants, risks). |
| **SLM** | Small language model (≈8B parameters) used for extraction and classification. |
| **SPIFFE / SVID** | Workload identity framework and its X.509 identity documents, issued via Istio/SPIRE; the identity the kill switch revokes. |
| **TDI** | Technical Debt Index = component complexity × risk weight (Agent 5). |
| **Tech Radar** | ADOPT / TRIAL / ASSESS / HOLD rings assigned to components. |
| **Tier** | See compute-aware routing. |
| **Ubiquitous language** | DDD term: the vocabulary a bounded context is designed and discussed in. One glossary per domain (catalogue, learned, approved-design and human terms) that prefills prompts and grounds designs. |
| **Vision tier** | Multimodal model tier; reads architecture diagrams and screenshots attached to intents (Agent 2). |
| **Vocabulary index** | The ubiquitous language embedded with the local embedding model (in memory or pgvector); hybrid search matches prompts to terms and identifiers to their canonical term. |
| **TOGAF** | The Open Group Architecture Framework; the ADM/BDAT vocabulary used in the decks. |
| **TRA** | Targeted Risk Analysis (PCI-DSS v4 term): a structured report of a violation, its regulatory basis and remediation, produced by Agent 3. |
| **vLLM** | Inference server exposing an OpenAI-compatible API for the locally hosted models. |
| **Workflow (durable)** | A versioned sequence of steps whose state is persisted after every transition so it can suspend and resume across processes. |
| **Zod** | TypeScript schema library used for every contract: inputs, model outputs, configuration. |
