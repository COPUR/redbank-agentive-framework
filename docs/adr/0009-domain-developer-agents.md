# ADR 0009 — Domain developer agents: one codebase, one worker per business domain

**Status:** Accepted · **Date:** 2026-09-28

## Context

The five governance agents classify, split, review, decide and audit; none of them *produces* a service.
The next capability the framework needs is to develop microservices for each core-banking domain under that
domain's regulatory policy — with the same guarantees as everything else: the model proposes, deterministic
code decides, humans approve the risky parts, and every artefact can be reviewed and reproduced.

Two shapes were considered: seven separate applications (one per domain) or one application instantiated
per domain. Seven applications would drift apart and multiply the policy code, which is exactly the code
that must not drift.

## Decision

* **A domain catalogue** (`shared-core/schema/domains.ts`) declares the seven domains — `accounts`, `cards`,
  `payments`, `lending`, `customer`, `ledger`, `open-finance` — with their BIAN service domains, PCI scope,
  regulations, sensitive and forbidden fields, API exposure profile, base risk and keywords. The catalogue is
  policy data; adding a domain is a catalogue entry and a fixture.
* **One domain-agent application** (`apps/domain-agent`), started once per domain with `REDBANK_DOMAIN`, each
  instance serving activities in its own namespace (`cards.designService`, …). The orchestrator routes by
  the domain of the request (dynamic activity names), so one workflow definition serves every domain.
* **Three deterministic stages after the model.** The model returns a `ServiceDesign` (Zod contract). The
  *domain policy* repairs it — forbidden fields removed (sensitive authentication data), sensitive fields
  tokenised, encrypted or hashed, exposure and authentication forced by the profile, residency pinned,
  references repaired, risk classified — and records every change as an adjustment for the reviewers. The
  *generator* turns the blueprint into a byte-identical scaffold (contracts, migration, TypeScript skeleton,
  tests, Dockerfile, CI, Kustomize with Istio STRICT and default-deny policy). Agent 3 then scans the design
  as an LLD and the CAB approves it before the scaffold is generated and published.
* **Designs are never reused for similar inputs**: the design call uses exact-only caching (ADR 0010).

## Consequences

* "Develop microservices for this estate" is one intent (`Develop_Estate`): Agent 2 tags each bounded
  context with its domain, and one child workflow per context is developed by the matching agent, each with
  its own CAB gate. Child workflows and the `children` await type were added to the runtime for this.
* Generated services are starting points, not products: contracts, schema, security posture and tests are
  generated and compile; the handlers throw `NotImplementedError` until engineers implement them. The
  scaffold manifest (sha256 per file, design fingerprint) makes regeneration and review diff-able.
* The policy is the place where the bank's rules live; it is deterministic and unit-tested, and its
  adjustments are visible in the README, the compliance mapping and the CAB request of every service.
* Only TypeScript scaffolds are generated today; other stacks are a generator concern, not an agent concern.
