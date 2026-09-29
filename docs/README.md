# Documentation map

| Read this when… | Document |
| :-- | :-- |
| you need the big picture, the drivers and the target architecture | [HLD.md](HLD.md) |
| you are going to change or extend the code | [LLD.md](LLD.md), then the tests next to the module |
| you must know what is real today before promising it to anyone | [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) |
| you are deploying or configuring an environment | [CONFIGURATION.md](CONFIGURATION.md), `../.env.example`, `../docker-compose.yml`, [`../deploy/k8s/README.md`](../deploy/k8s/README.md) |
| you need the inventory of workspaces, modules and files | [architecture_codex.md](architecture_codex.md) |
| you want to know why something was decided | [adr/](adr/README.md) |
| an acronym is unclear | [GLOSSARY.md](GLOSSARY.md) |
| you are presenting to the Architecture Review Board | [presentation_ARB.md](presentation_ARB.md) |
| you are presenting to the Change Advisory Board | [presentation_CAB.md](presentation_CAB.md) |
| you are running a proof of concept for a client | [presales_PoC.md](presales_PoC.md) |
| you are answering an RFP | [presales_RFP.md](presales_RFP.md) |

## Conventions

* **Target vs. current.** The HLD and the decks describe the target; the LLD describes the code;
  IMPLEMENTATION_STATUS.md reconciles the two. When you change a capability, update the status file in the
  same change.
* **Diagrams are code.** Sources live in `diagrams/*.mmd` (Mermaid). `npm run docs:diagrams` (or
  `sh docs/diagrams/render.sh`) renders `docs/*.svg`; the documents and the storyboard embed the SVGs. The
  2.0.0 PlantUML sources have been removed (ADR 0007).
* **Names.** Code names are used verbatim in documents (`CognitiveClient`, `HitlManager`, `KillSwitch`,
  `PgVectorCacheStore`) so that a reader can grep for them.
* **Claims.** Numbers that are not measured by this repository are labelled as targets. The list of such
  claims is at the end of IMPLEMENTATION_STATUS.md.
