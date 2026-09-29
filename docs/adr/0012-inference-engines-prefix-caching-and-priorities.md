# ADR 0012 — Inference engine profiles, prefix-cache-friendly prompts and request priorities

**Status:** Accepted · **Date:** 2026-09-29

## Context

ADR 0002 fixed the API shape (OpenAI-compatible, local) but not the engine behind it, and the two engines
the bank evaluates behave differently where it matters for an agent fleet:

* **vLLM** schedules with continuous batching and, with automatic prefix caching enabled, reuses the KV
  cache of any prompt prefix it has already computed. It accepts a per-request `priority` when started with
  `--scheduling-policy priority` (lower runs first), and a `json_schema` response format with `strict`
  guided decoding.
* **SGLang** keeps a radix tree of every prefix it has served (RadixAttention) and orders its batch by the
  longest shared prefix, so requests that share a system prompt are served together; it accepts the
  `json_schema` response format (plus its own `regex` and `ebnf` constraints) but no `strict` flag and no
  per-request priority in the OpenAI API.

Both reward the same prompt layout — a long, identical prefix followed by the variable part — and both
punish the opposite: a timestamp or a request id at the top of the system prompt invalidates the cache
for every request. Meanwhile an interactive request (a human waiting on a gateway intent or an approval)
and a batch request (an estate-wide fan-out of designs, a nightly audit) should not queue as equals, and
an endpoint that is down should not be hammered by every retry loop of every agent.

## Decision

* `INFERENCE_ENGINE` (`vllm` default, `sglang`, `generic`) selects an *engine profile* in
  `OpenAiCompatibleLlmProvider`. The profile decides how structured output is requested (`strict`
  `json_schema` on vLLM and generic, plain `json_schema` on SGLang; `json_object` when
  `VLLM_STRUCTURED_OUTPUT=json_object`) and whether a priority is sent (vLLM: `0` for `interactive`, `10`
  for `batch`; SGLang: none, its scheduler orders by prefix). Nothing else in the framework knows the engine.
* Every prompt is laid out for prefix caching: the **prefill** (the domain's ubiquitous language and skills,
  sorted, timestamp-free) comes first, then the fixed task preamble and the JSON Schema, then the
  request-specific context (ADR 0013), and the variable request itself is the user turn. The prefill is
  part of the cache namespace, so a changed vocabulary is a new intent space. The provider records the
  engine's `cached_tokens` per call (`TokenUsage.cachedPromptTokens`; metric `inference_prompt_tokens_total`
  with the label `cached="yes"|"no"`) so the prefix hit rate is observable.
* Callers declare `priority: 'interactive' | 'batch'` on `askJson()`; agents serving a workflow step of a
  fan-out use `batch`, the gateway's guard and anything a human waits for use `interactive`.
* Every request carries `x-redbank-prefix-key`, a hash of its stable prefix (schema, instructions,
  prefill). Behind several engine replicas a router that hashes on this header (Envoy consistent hashing,
  NVIDIA Dynamo's KV-aware routing) keeps one prefix on one replica — *cache-aware routing* rather than
  load-only routing, which sends a domain's requests to cold replicas and forfeits the prefix hits.
* The adapter records the total response time of every request (`inference_request_duration_seconds`,
  per tier, engine and outcome); dashboards read its p95/p99, not the mean. Calls are not streamed, so
  TTFT and TPS are not distinguished — total response time is the honest metric for a JSON contract.
* The provider carries a circuit breaker (`LLM_CIRCUIT_BREAKER_FAILURES`, `LLM_CIRCUIT_BREAKER_RESET_MS`):
  after N consecutive transport failures every call fails fast until the reset window passes and one
  probe succeeds. Retry loops see a non-retryable error and stop.

## Consequences

* Switching engines is configuration; the test suite covers both profiles against a fake endpoint.
* The layout follows the prefix-caching rule (the cache matches from the first token to the first
  non-repeated one, so novel tokens go last) and the "smallest model that passes the evals" rule from
  *Inference Engineering* (Kiely): the SLM tier exists so extraction never wakes the 70B model, and the
  vision tier is treated as a long-prompt LLM (diagrams are read once and their findings enter the text
  prompts as evidence).
* The prefill is deliberately the *same* for every request of a domain, which is also what makes it a
  stable vocabulary for grounding (ADR 0013): prefix caching and hallucination control pull in the same
  direction.
* Priorities are a hint, not an SLA: with SGLang they are ignored, and even with vLLM a long batch prompt
  already in flight is not pre-empted. Latency guarantees for interactive paths come from capacity, not
  from this flag.
* `cached_tokens` is only reported by engines that expose it; the metric reads zero elsewhere and that is
  the signal to enable prefix caching on the server (`--enable-prefix-caching` on vLLM; on by default in
  SGLang).

**Governance.** `packages/shared-core/src/adapters/llm/openai_compatible.test.ts` pins the engine profiles,
the routing header and the circuit breaker; `tools/e2e/src/fitness.test.ts` keeps every model call of every
agent on `CognitiveClient`, so no prompt can bypass the layout.
