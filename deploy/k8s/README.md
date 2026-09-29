# Kubernetes deployment (Kustomize)

```sh
kubectl apply -k deploy/k8s/overlays/mock     # everything in mock mode: no GPU, no external systems
kubectl apply -k deploy/k8s/overlays/live     # live mode: patch the inference endpoint and provide real secrets first
kubectl kustomize deploy/k8s/base | kubeconform -strict -ignore-missing-schemas   # optional validation
```

| Namespace | Workloads | Reachable from |
| :-- | :-- | :-- |
| `gateway` | `agent-gateway` (2 replicas) | the Istio ingress gateway only |
| `orchestration` | `temporal-orchestrator` (one-replica StatefulSet with its own volume) | `agent-gateway` |
| `agents` | Agents 1–5 and the seven `domain-*` workers | `temporal-orchestrator` (activities); the console (`/healthz`, `/metrics`) |
| `console` | `console-ui` (2 replicas, PodDisruptionBudget): the HITL queue, observation and workflows for the people who decide | the identity-aware Istio ingress gateway only — it sets the user header the console trusts in live mode |

Every namespace has Istio `PeerAuthentication` STRICT, an `AuthorizationPolicy` allow-list that mirrors
the call graph, and a default-deny `NetworkPolicy` (no public egress: inference, data and events are
in-country services in the `inference` and `data` namespaces). Prometheus scrapes `/metrics` through
the `PodMonitor`. Agent 3 holds the only kill-switch rights: `deployments/scale` in `agents` and
`authorizationpolicies` in `istio-system`.

Secrets are a template (`base/secrets.yaml`) so the mock overlay is self-contained. The live overlay
deletes the templates and replaces them with `ExternalSecret`s (`overlays/live/external-secrets.yaml`)
backed by AWS Secrets Manager in the UAE region through the External Secrets Operator: one entry per
namespace (`redbank/agentive/<namespace>`) whose JSON keys are the environment variables. The live
overlay also switches on the GitHub provider for scaffold pull requests, the gateway rate limit behind
the ingress (`GATEWAY_TRUST_PROXY`), trusts the console's proxy header (`CONSOLE_TRUST_PROXY_AUTH`, so
decisions carry verified `console-sso` evidence; the OIDC `RequestAuthentication` at the ingress gateway is
the platform's), and keeps the cloud escalation tier off (`CLOUD_LLM_ALLOWED=false`).
The orchestrator keeps one replica while the file-backed store is in use (the revision compare-and-set
is single-node); Temporal.io removes that limit.

The manifests follow the *Kubernetes Patterns* the bank standardises on: predictable demands (memory
requests equal limits, CPU may burst under a limit), health probes on every workload, managed lifecycle
(termination grace periods sized for in-flight inference and workflow steps; the processes stop on SIGTERM
and finish persisting first), a singleton service for the orchestrator (a one-replica StatefulSet with its
own volume, so at most one process ever owns the file store), PodDisruptionBudgets and zone/node spread
for the gateway and the console, process containment (non-root, no privilege escalation, all capabilities dropped,
read-only root filesystem, seccomp), network segmentation (default-deny plus Istio L7 allow-lists),
secure configuration (External Secrets in live mode) and least-privilege RBAC.

ArgoCD applications for both overlays are in `deploy/argocd/` (see its README).
