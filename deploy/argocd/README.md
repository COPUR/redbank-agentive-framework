# ArgoCD delivery

The framework is delivered GitOps-style: the Kustomize overlays under `deploy/k8s/overlays` are the
desired state, ArgoCD applies them.

| Manifest | Purpose |
| :-- | :-- |
| `project.yaml` | `AppProject` `redbank-agentive`: the allowed repository, destination namespaces (`gateway`, `orchestration`, `agents`, `console`, `istio-system`), cluster-scoped kinds (namespaces, kill-switch RBAC, the secret store) and two roles (platform engineering syncs, the CAB reads). |
| `application-mock.yaml` | Mock mode on a cluster, automated sync with prune and self-heal from `master`. |
| `application-live.yaml` | Live mode, manual sync from a release tag (`v2.4.0`), secrets from AWS Secrets Manager through the External Secrets Operator. |

```sh
kubectl apply -f deploy/argocd/project.yaml
kubectl apply -f deploy/argocd/application-mock.yaml
kubectl apply -f deploy/argocd/application-live.yaml      # then sync from the ArgoCD UI/CLI after the CAB approval
argocd app diff redbank-agentive-live                      # what a release would change
argocd app sync redbank-agentive-live --prune=false
```

Prerequisites of the live application: the External Secrets Operator installed with an IRSA-bound
service account (`external-secrets/external-secrets`) that may read `redbank/agentive/*` in AWS Secrets
Manager (`me-central-1`), the Istio control plane, Prometheus Operator CRDs (the `PodMonitor`), and the
in-country inference, data and events services in the `inference` and `data` namespaces.

Release procedure: cut a tag (`git tag v2.4.0 && git push --tags`), move `targetRevision` in
`application-live.yaml` on a pull request that carries the CAB reference, merge, sync. Rolling back is
moving the tag back and syncing again; ArgoCD keeps the history of every sync.
