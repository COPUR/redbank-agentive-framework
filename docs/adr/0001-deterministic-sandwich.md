# ADR 0001 — Models produce Zod-validated data; code makes decisions

**Status:** Accepted · **Date:** 2026-06-28 (documented), 2026-09-28 (implemented)

## Context

Large language models are non-deterministic and occasionally wrong. A framework that lets them influence
core-banking architecture needs a boundary that a regulator, an auditor and an engineer can all reason about:
what can a model do, and what can it never do?

## Decision

Every interaction with a model is an `askJson()` call that carries a Zod schema. The model's only output is a
JSON object that satisfies that schema; the system prompt includes the JSON Schema derived from it, the
response is parsed and validated, and a rejected response is retried with the validator's issues appended
(bounded). Only validated objects reach business code. Business rules — compliance rule catalogue, ARB
decision weights, technical-debt scoring, DDL generation — live in named modules with characterisation
tests and are never delegated to a model. Side effects (Jama, Jira, GitOps, containment) are executed by
adapters behind ports, never by model output.

Inputs are validated with Zod and stripped of PII before inference; the same sanitiser is the logger's
redactor.

## Consequences

* Outcomes are reproducible given the same validated object; the model's contribution is inspectable
  (`rawText`, `attempts`, `issues`) and priced.
* Adding a capability means writing a schema and a rule, not a prompt that "does the right thing".
* Prompts become longer (the schema travels with them); the semantic cache and the SLM tier offset the cost.
* Rules encoded in code can be wrong too; they are unit-tested and reviewed like any other code.
