# ADR 0007 — Mermaid as the single diagram source

**Status:** Accepted · **Date:** 2026-09-28

## Context

The 2.0.0 diagrams were C4-PlantUML sources plus rendered SVGs. Rendering required a Java toolchain and network
access to fetch the C4-PlantUML includes, so the SVGs drifted from the sources as soon as either changed, and
GitHub could not render the sources inline.

## Decision

Diagram sources are Mermaid files in `docs/diagrams/` (flowcharts with subgraph boundaries for the C4 views —
Mermaid's native C4 layout was not legible enough — and sequence diagrams for flows). `render.sh` /
`npm run docs:diagrams` renders `docs/*.svg` with mermaid-cli under the filenames the documents and the
storyboard already use. The `*.puml` files are superseded and have been removed from the repository.

## Consequences

* Diagrams render on GitHub without tooling and are reviewable as text in pull requests.
* The C4 visual vocabulary is approximated (colours and stereotypes by class), not the official C4-PlantUML
  styling; that trade-off was accepted for legibility and maintainability.
* mermaid-cli needs a headless Chromium to produce SVGs; CI does not re-render, so the SVGs are committed.
