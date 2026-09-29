# ADR 0013 — Vocabulary vector index, hybrid similarity search and a local-first inference cascade

**Status:** Accepted · **Date:** 2026-09-29 · Amends ADR 0002

## Context

The ubiquitous language (one glossary per domain: catalogue terms, terms learned from requirements,
the names of approved designs, terms a human accepted) already feeds two things: the prompt prefill,
so the model designs in the bank's words, and the grounding checks, which treat any identifier outside
the language and the request as a potential hallucination. Both are *lexical*. A prefill of a hundred
terms cannot tell the model which twelve matter for this request, and a grounding check cannot tell a
true invention (`weatherForecast` in a cards design) from a near miss for an established concept
(`cardPossessor` for `Cardholder`) — both reach a human as "ungrounded", and the human is the only place
the drift is corrected.

Separately, the bank asked for a rule for using external models: local inference first, always, and a
frontier model only when the local tiers cannot deliver — without giving up the data-residency position
of ADR 0002.

## Decision

### 1. The language is embedded

`VocabularyIndex` embeds one document per glossary term — `term (kind): definition. Also called:
aliases.` — with the same local embedding model the semantic cache uses (`VLLM_MODEL_EMBEDDING`,
hashing in mock mode). `InMemoryVocabularyIndex` holds a domain's documents in the process (a glossary has
tens to a few hundred terms; a scan beats any index there). `PgVectorVocabularyIndex` shares them between
the workers of a domain in `domain_vocabulary_embeddings` (migration 005) with an HNSW cosine index, for
glossaries that keep growing with learned and approved terms. Indexing is incremental: a term is re-embedded
only when its document's fingerprint changed, departed terms are removed, and every use of the index first
reconciles it with the glossary (one embedding per new term, nothing otherwise).

### 2. Retrieval is hybrid

Every search produces a lexical ranking and a semantic ranking. The lexical score of a term for a
*prompt* is 1 when the prompt names the term or an alias (as a word, a compound or a multi-word phrase),
otherwise the share of the term's words the prompt contains, weighted by how distinctive each word is
across the glossary (`1 / (1 + log2 df)`, so "card" in the cards domain counts for little and
"chargeback" for much). The semantic score is the cosine similarity of the prompt and the term document.
The two rankings are fused with reciprocal rank fusion (k = 60), which is robust to their different
scales; a threshold on the better raw score (default 0.35) keeps unrelated terms out. The lexical side
is deliberately *term-centric*: the term and its aliases are one blended field with one inverse document
frequency, the strategy full-text engines recommend for entity search (a name split across fields must not
be out-scored by a common word repeated across them). For an
*identifier* (`cardPossessor`) the lexical score is the word overlap of the two names (Jaccard) and the
fusion is a weighted sum (0.7 semantic, 0.3 lexical): the nearest canonical term is a question of meaning,
and one shared common word must not decide it.

### 3. Matching happens before and after the model

*Before inference*, `VocabularyMatcher.matchPrompt` retrieves the terms a request is about and renders
them as a "vocabulary relevant to this request" block. The block is request-specific, so it goes at the
**end** of the system prompt (`AskJsonOptions.context`, after the schema): the stable prefill keeps its
place at the top and the prefix cache keeps hitting (ADR 0012). The block is part of the cache key.

*After inference*, `semanticVocabularyGrounding` runs the lexical vocabulary check and, for every
identifier it rejects, asks the index for the nearest canonical term. Above the canonical threshold
(default 0.55) the issue becomes a correction the self-healing loop applies on the next attempt — "the
closest established term is 'Cardholder' (role) — use it instead"; below it the identifier stays a plain
issue and, if it persists, is put to a human as before. Nothing is accepted silently: a suggestion is
still a rejection of the attempt that produced it.

### 4. Local first, cloud second — and only by decision

`ModelTier` gains `cloud`, served by `TieredLlmProvider` in front of the local engine. The tier does not
exist unless the deployment sets `CLOUD_LLM_ALLOWED=true` with `CLOUD_LLM_BASE_URL` and `CLOUD_LLM_MODEL`;
a live runtime refuses to start with it unless a PII redactor is configured. `CognitiveClient` never
chooses it first: when the primary local tier has spent its retries on schema or grounding failures, the
whole conversation — including every rejected output and its corrections — goes once to the escalation
tier (`escalateTo`, default `cloud` when enabled, `false` per call to forbid it). Every text part is
redacted before it leaves, requests with images are refused, every escalation is counted
(`inference_escalations_total`, `inference_cloud_requests_total`) and logged at warn level, and the
cost is attributed at `PRICE_PER_1K_CLOUD`.

This amends ADR 0002: the framework now *has* an adapter path to an external model, but it is closed by
default, requires a change the CAB can see (a configuration switch and a secret), and carries only
redacted text of a request the local tiers already failed. Requirements, CMDB exports and designs of
the cardholder-data environment stay local unless the bank decides otherwise per deployment.

## Consequences

* Hallucination handling moves one step earlier: most vocabulary drift is corrected by the model itself
  within the retry budget; humans see the residue. The domain agents report the matched terms and the
  suggestions with every design for audit.
* The index is *derived* state, never the source of truth: it can be rebuilt from the glossary at any
  time (and is, incrementally, on every use), nothing depends on it being present, and a lost or
  corrupted index costs one re-embedding pass. The glossary remains the only state a human edits.
* In Evans's terms the glossary *is* the ubiquitous language, and a review of ungrounded terms is a
  "model out loud" moment: a term humans keep accepting is the language moving ahead of the catalogue,
  and a catalogue term nobody's requests ever match is a candidate for retirement. Both are visible in the
  glossary sources and the match metrics (`vocabulary_prompt_matches`, `vocabulary_canonical_lookups_total`).
* Prompts grow by the relevant-vocabulary block (a dozen lines) and every design request costs one
  embedding of the prompt plus one per new glossary term — negligible next to the design inference.
* The default thresholds (0.35 to match, 0.55 to canonicalise) were set with lexical hashing embeddings
  and a fake semantic model in the tests; a live deployment tunes them against its embedding model
  (`VocabularyMatcherOptions`, and the domain agents' `matchPrompt` / `canonical` calls).
* Cloud escalation is a policy decision recorded outside the code: leaving `CLOUD_LLM_ALLOWED` unset is
  exactly ADR 0002. Enabling it is visible in every runtime's `/healthz` (`escalation: cloud (<model>)`),
  in the metrics and in the logs.
* The escalation tier receives the correction history, so it answers the question the local model could
  not, not a fresh one; it is also why the cascade is limited to one attempt by default — a frontier
  model that still cannot ground the answer is a signal the request, not the model, is the problem.

**Governance.** `tools/e2e/src/fitness.test.ts` checks that exactly one adapter knows the `cloud` tier,
that it redacts every text part and refuses images, that `CLOUD_LLM_ALLOWED` defaults to `false` and that a
live runtime refuses the tier without a redactor; `config.test.ts` and `runtime.test.ts` pin the same
behaviour at the API; `vocabulary_index.test.ts` pins the retrieval semantics with a stand-in semantic model.
