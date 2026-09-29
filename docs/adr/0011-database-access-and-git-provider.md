# ADR 0011 — Database access through an optional driver, and scaffolds delivered as pull requests

**Status:** Accepted · **Date:** 2026-09-29

## Context

Until 2.2.0 `DATABASE_URL` only *marked* the pgvector store as desired: the application had to build a pool
and pass a `SqlExecutor` in, and no application did, so the live-mode wiring for the cache, the regulatory
corpus, the glossary and the kill switch's memory freeze was never exercised. In the same spirit the
generated microservice scaffolds were written to a directory (`GENERATED_DIR`) and stopped there, although
the whole point of `Develop_Domain_Microservice` is a reviewable change in the bank's repository.

## Decision

* `bootstrapAgent()` opens the pool itself in live mode when `DATABASE_URL` is set, through
  `createSqlExecutor()`, which loads the `pg` driver dynamically. `pg` is an *optional* dependency of
  `@redbank/shared-core`: mock mode, tests and CI never need it, and a live deployment without it fails at
  start-up with a message that names the missing module. The pool is closed when the process stops. A
  migration runner (`npm run db:migrate`) applies `data/migrations/*.sql` in order, records each file's
  checksum in `schema_migrations`, skips what was applied and reports any file whose checksum changed
  afterwards (drift is reviewed, never silently re-applied).
* Source control is a port (`GitProvider`) with two adapters. `SimulatedGitProvider` records the request and
  can write the branch tree to disk (mock mode, tests). `GitHubGitProvider` uses the GitHub REST API — the
  Git Data API for one commit carrying the whole scaffold, then the Pulls API — and is idempotent: an existing
  branch is moved to the new commit, an existing open pull request is returned instead of a duplicate.
  `gitops.publishScaffold` opens the pull request under `<GIT_SCAFFOLD_PATH>/<service>/` of
  `GIT_REPOSITORY` and, when `GENERATED_DIR` is set, keeps a local copy of the scaffold whatever the provider.
* Both adapters speak plain `fetch`; there is no Git binary in the images and no clone on disk.

## Consequences

* A live deployment is one environment variable away from the shared cache, corpus and glossary; the
  configuration reference documents the `pg` requirement.
* Every generated service arrives where the bank reviews code, with the design's compliance and boundary
  documents inside the change; the CAB approval that preceded it is referenced in the pull request body.
* GitLab, Bitbucket or Azure DevOps are additional adapters of the same port; the workflow does not change.
* Tokens for the Git provider are fine-grained (`contents: write`, `pull_requests: write` on one repository)
  and live in the secret store, never in configuration files.

**Governance.** `git.test.ts` runs both providers against a fake GitHub API (including the branch-exists and
pull-request-exists paths); `pg_executor.test.ts`, `migrations.test.ts` and `bootstrap.test.ts` cover the
optional driver, the checksum-tracked runner and the pool's lifecycle; `tools/e2e/src/fitness.test.ts` keeps
the secret templates free of live values.
