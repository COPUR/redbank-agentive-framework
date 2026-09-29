# ADR 0006 — DPoP proof-of-possession and a layered prompt guard at the gateway

**Status:** Accepted · **Date:** 2026-09-28

## Context

The gateway is the only entry point for intents and for human decisions. Bearer tokens alone can be replayed
by anyone who obtains them, and prompts are a new attack surface (injection, exfiltration of the system prompt,
jailbreaks, stored XSS aimed at downstream UIs). FAPI 2.0, which CBUAE's open-finance standard references,
requires sender-constrained tokens.

## Decision

* Every request carries a DPoP proof (RFC 9449) verified with `node:crypto` only: `typ`, algorithm
  allow-list (ES256/ES384/RS256/PS256/EdDSA), `htm`/`htu` binding, freshness window, `jti` replay cache,
  signature, optional `ath`/`nonce`. A proof demonstrates possession of a key, not an identity, so the
  verified thumbprint is authorised against a registry of client keys (`GATEWAY_ALLOWED_JKTS`); the approver
  identity of a manual decision is the thumbprint, never a name supplied in the body. Token issuance is the
  identity platform's job; the gateway does not mint tokens, and binding proofs to IdP tokens (`ath`) is the
  next step once that platform is integrated.
* Payloads pass a layered prompt guard: deterministic heuristics first (cheap, always on), then a Llama Guard
  classifier on the `guard` tier in live mode. The composite stops at the first unsafe verdict and fails closed
  when the classifier output is unparseable.
* Human decisions reach the gateway either as Slack interactions verified by HMAC signature and timestamp, or
  as DPoP-authenticated JSON. Decisions record their evidence.
* No web framework: `node:http` keeps the dependency surface minimal for a security-critical component.

## Consequences

* Replayed or re-targeted proofs are rejected; the tests include forged, mis-bound and replayed proofs.
* The replay cache is per process; multiple gateway replicas need a shared cache (e.g. the database) before
  horizontal scaling.
* Heuristics produce some false positives on adversarial-sounding but legitimate text; the rules are
  configurable and the tests document the accepted benign phrasings.
