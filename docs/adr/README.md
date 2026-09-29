# Architecture decision records

Decisions that shape the framework, in the format *context → decision → consequences*. ADR 0001–0004 record
decisions that were already embodied in the 2.0.0 documentation and are now backed by code; 0005–0007 were
taken while building 2.1.0; 0008–0010 while building 2.2.0; 0011–0013 while building 2.3.0; 0014 while building 2.4.0.

| ADR | Title | Status |
| :-- | :-- | :-- |
| [0001](0001-deterministic-sandwich.md) | Models produce Zod-validated data; code makes decisions | Accepted |
| [0002](0002-local-inference-and-data-residency.md) | All inference on locally hosted models behind an OpenAI-compatible API | Accepted, amended by 0013 |
| [0003](0003-compute-aware-routing-and-semantic-cache.md) | Three model tiers and a namespaced semantic cache | Accepted |
| [0004](0004-durable-workflows-for-hitl.md) | Human approvals as durable workflow suspension (Temporal.io target) | Accepted |
| [0005](0005-ports-and-adapters-with-mock-and-live-modes.md) | Hexagonal core with explicit mock and live modes | Accepted |
| [0006](0006-zero-trust-ingress-dpop-and-prompt-guard.md) | DPoP proof-of-possession and a layered prompt guard at the gateway | Accepted |
| [0007](0007-diagrams-as-code-mermaid.md) | Mermaid as the single diagram source | Accepted |
| [0008](0008-interim-http-transport-and-service-auth.md) | Interim HTTP transport between the tiers with a shared service token | Accepted |
| [0009](0009-domain-developer-agents.md) | Domain developer agents: one codebase, one worker per business domain | Accepted |
| [0010](0010-exact-only-cache-for-control-decisions.md) | Exact-only semantic caching for control decisions | Accepted |
| [0011](0011-database-access-and-git-provider.md) | Database access through an optional driver; scaffolds delivered as pull requests | Accepted |
| [0012](0012-inference-engines-prefix-caching-and-priorities.md) | Inference engine profiles, prefix-cache-friendly prompts and request priorities | Accepted |
| [0013](0013-vocabulary-vector-index-and-local-first-cascade.md) | Vocabulary vector index, hybrid similarity search and a local-first inference cascade | Accepted |
| [0014](0014-human-console-and-proxy-identity.md) | A human console that derives its queue and borrows its identity | Accepted |

To add one: copy the structure of an existing record, number it sequentially, link it here, and reference it
from the documents it affects. Where a decision can be checked mechanically, add a fitness function to
`tools/e2e/src/fitness.test.ts` (dependency rule, data residency, ingress contract, secret templates) and name
it in the record's **Governance** line: a decision that is never checked is only a wish.
