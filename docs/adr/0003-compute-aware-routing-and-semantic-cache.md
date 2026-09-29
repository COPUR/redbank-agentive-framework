# ADR 0003 — Three model tiers and a namespaced semantic cache

**Status:** Accepted · **Date:** 2026-06-28 (documented), 2026-09-28 (implemented)

## Context

Inference cost and latency scale with model size, and most agent work is extraction or classification that a
small model does well. Many intents repeat with minor wording changes (the same CMDB export, the same
requirement re-submitted).

## Decision

* Three explicit tiers: `guard` (safety classifier, Llama Guard 3 8B — used only by the prompt guard),
  `slm` (≈8B instruct — extraction, classification) and `llm` (≈70B instruct — reasoning). The caller chooses
  the tier (`askSlm` / `askLlm`); the provider maps tiers to model ids from configuration. Llama Guard is never
  used as a general-purpose SLM.
* A semantic cache in front of the provider, keyed by `${agentId}:${schemaName}:${tier}` namespaces, with an
  exact SHA-256 path and an embedding-similarity path (threshold 0.95). Cached objects are re-validated
  against the schema. Live storage is PostgreSQL + pgvector; embeddings come from the inference endpoint.
* A FinOps ledger prices every call per tier and attributes it to the agent; cache hits record avoided cost.

## Consequences

* Cost attribution and tests are simple because routing is explicit; automatic escalation by task complexity
  can be layered on later without changing the API.
* A cache hit can only ever return an object that satisfied the requesting contract; namespaces prevent
  cross-contract reuse even for identical prompt text.
* The hashing embeddings used offline capture lexical overlap only; production must configure a real
  embedding model, and the threshold should be tuned per deployment.
