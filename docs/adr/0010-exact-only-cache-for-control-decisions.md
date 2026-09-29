# ADR 0010 — Exact-only semantic caching for control decisions

**Status:** Accepted · **Date:** 2026-09-28

## Context

The semantic cache reuses a validated answer when a new prompt is *similar* enough (cosine similarity
≥ 0.95) to one already answered in the same contract namespace. That is the right trade for classification
and design proposals: two near-identical requirements deserve the same domain. It is the wrong trade for a
compliance verdict. While wiring the fleet end to end, a design that differed from an already-scanned one by
a single fact (`hasFapi2: false` instead of `true`) was served the earlier *compliant* verdict from the cache
in mock mode; with production embeddings the same failure is plausible whenever the differing fact is a small
part of a long prompt.

## Decision

`askJson()` accepts `cache: true | 'exact' | false`. With `'exact'`, the lookup answers only for the
identical normalised prompt (SHA-256 fast path) and never consults the similarity index; entries are still
recorded, so an identical re-scan is free. Contracts whose answer is a *control decision* use `'exact'`:
Agent 3's `ComplianceVerdict` and the domain agents' `ServiceDesign`. Contracts whose answer is a
classification or an estimate keep the default.

## Consequences

* A verdict can no longer be inherited by a similar design; the cost is one inference per distinct design,
  which is the cost of the decision.
* Deterministic rules keep running regardless of the cache (the CDE-bypass rule caught the case above even
  when the model verdict was stale); the change closes the gap for violations that only the model sees.
* The choice is per contract and explicit in the code, next to the schema it applies to; reviewers can see
  which answers may be reused for similar inputs and which may not.
