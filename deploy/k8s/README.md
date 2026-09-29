# Kubernetes deployment (Kustomize)

```sh
kubectl apply -k deploy/k8s/overlays/mock     # everything in mock mode: no GPU, no external systems
kubectl apply -k deploy/k8s/overlays/live     # live mode: patch the inference endpoint and provide real secrets first
kubectl kustomize deploy/k8s/base | kubeconform -strict -ignore-missing-schemas   # optional validation
```

| Namespace | Workloads | Reachable from |
| :-- | :-- | :-- |
| `gateway` | `agent-gateway` (2 replicas) | the Istio ingress gateway only |
| `orchestration` | `temporal-orchestrator` (1 replica + PVC) | `agent-gateway` |
| `agents` | Agents 1–5 and the seven `domain-*` workers | `temporal-orchestrator` |

Every namespace has Istio `PeerAuthentication` STRICT, an `AuthorizationPolicy` allow-list that mirrors
the call graph, and a default-deny `NetworkPolicy` (no public egress: inference, data and events are
in-country services in the `inference` and `data` namespaces). Prometheus scrapes `/metrics` through
the `PodMonitor`. Agent 3 holds the only kill-switch rights: `deployments/scale` in `agents` and
`authorizationpolicies` in `istio-system`.

Secrets are a template (`base/secrets.yaml`) so the mock overlay is self-contained; in a real cluster
replace them with an `ExternalSecret` backed by AWS Secrets Manager in the UAE region. The
orchestrator keeps one replica while the file-backed store is in use (the revision compare-and-set
is single-node); Temporal.io removes that limit.
