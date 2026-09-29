# ADR 0002 — All inference on locally hosted models behind an OpenAI-compatible API

**Status:** Accepted, amended by [ADR 0013](0013-vocabulary-vector-index-and-local-first-cascade.md) · **Date:** 2026-06-28

## Context

CBUAE data-residency obligations and PCI-DSS scope make it unacceptable for design documents, requirements or
any customer data to be sent to a public model API. At the same time the engineering ecosystem (tooling,
SDKs, evaluation harnesses) is built around the OpenAI API shape.

## Decision

Models are hosted on private GPU nodes in an air-gapped subnet and served by vLLM, which exposes an
OpenAI-compatible API. The framework's only inference adapter (`OpenAiCompatibleLlmProvider`) speaks that API
over plain `fetch` to a private base URL; there is no adapter for any SaaS model provider. Model choice per
tier is configuration (`VLLM_MODEL_*`), not code.

*Amendment (ADR 0013, 2.3.0):* an optional, off-by-default escalation tier on an external endpoint exists
for requests the local tiers could not answer; it receives redacted text only, never images, and must be
switched on per deployment. Leaving it off is this decision unchanged.

## Consequences

* Swapping models (e.g. a newer Llama or a fine-tuned bank model) is a configuration change.
* Structured-output support depends on the server version (`VLLM_STRUCTURED_OUTPUT=json_schema` requires
  guided decoding); Zod validation applies regardless.
* Capacity planning and GPU operations are the bank's responsibility; the framework exposes per-call token
  usage and cost attribution to support it.
* Mock mode exists so that development, CI and demos need no GPU at all.
