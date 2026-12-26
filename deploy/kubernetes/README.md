# Kubernetes example

Sample manifests for running `@keylease/proxy` on Kubernetes:

| File | Contents |
| --- | --- |
| `configmap.yaml` | Non-secret proxy configuration (`KEYLEASE_*`, `HOST`, `PORT`) |
| `deployment.yaml` | One proxy replica with `/healthz` liveness and `/readyz` readiness probes |
| `service.yaml` | ClusterIP Service on port 8080 |
| `kustomization.yaml` | Applies the three resources together |

The manifests match the published image and `packages/proxy/Dockerfile`: the
container listens on `8080`, runs as a non-root user, and is started with
`node dist/index.js`. `PORT` and `HOST` in the ConfigMap match the
container port and the Service `targetPort`, so changing one means changing all
three.

## Required Secret keys

The Deployment reads the Secret `keylease-proxy-secrets` through `envFrom`.
No Secret manifest is checked in, because a real seed must never be committed.

| Secret key | Required | Purpose |
| --- | --- | --- |
| `KEYLEASE_GATEWAY_SECRET` | Yes in production | Stellar secret seed (`S...`) of the gateway account registered in `keylease-core`. Enables batched `use_call` commits so on-chain `calls_used` tracks served traffic. Without it the proxy enforces quota only in its own process. |

If your Soroban RPC provider puts an API token in the URL, keep
`KEYLEASE_RPC_URL` in the Secret too and remove it from the ConfigMap. No other
Secret keys are required. Every other setting in `configmap.yaml` is public.
Never add the gateway seed to the ConfigMap.

Create the Secret without putting the seed in your shell history:

```bash
read -rsp 'Gateway secret seed (S...): ' KEYLEASE_GATEWAY_SECRET; echo
printf '%s' "$KEYLEASE_GATEWAY_SECRET" \
  | kubectl create secret generic keylease-proxy-secrets \
      --from-file=KEYLEASE_GATEWAY_SECRET=/dev/stdin
unset KEYLEASE_GATEWAY_SECRET
```

The value travels through stdin, so it never appears in the command line or
your shell history.

To rotate, write the new seed over the Secret and restart the Deployment:

```bash
read -rsp 'New gateway secret seed (S...): ' KEYLEASE_GATEWAY_SECRET; echo
printf '%s' "$KEYLEASE_GATEWAY_SECRET" \
  | kubectl create secret generic keylease-proxy-secrets \
      --from-file=KEYLEASE_GATEWAY_SECRET=/dev/stdin \
      --dry-run=client -o yaml \
  | kubectl apply -f -
unset KEYLEASE_GATEWAY_SECRET
kubectl rollout restart deployment/keylease-proxy
```

Follow [gateway key rotation](../../docs/runbook.md#4-gateway-key-rotation) so
the on-chain gateway and the proxy are changed deliberately.

## Deploy and verify

Create the Secret first: the Deployment uses a required `secretRef`, so pods
stay in `CreateContainerConfigError` until it exists.

```bash
kubectl apply -k deploy/kubernetes/
kubectl rollout status deployment/keylease-proxy

kubectl port-forward service/keylease-proxy 8080:8080 &
curl -sS -i http://127.0.0.1:8080/healthz
curl -sS -i http://127.0.0.1:8080/readyz
```

`/healthz` returns `200 {"status":"ok"}` as soon as the process is listening.
`/readyz` returns `200` only when the verifier holds a cached, reachable lease
state, and `503 verification_unavailable` until the instance has served a
verifiable request. A cold pod therefore starts `NotReady`.

Because a Service normally routes only to ready pods, that would leave a cold
pod with no traffic and no way to warm its cache. The Service sets
`publishNotReadyAddresses: true` so the first valid request can reach the pod,
warm the cache and flip `/readyz` to `200`; requests the proxy cannot verify
still fail closed with `401`/`403`/`503`. Readiness remains the signal for
`kubectl get pods` and for rollouts. If an ingress or a warm-up job sends the
first request instead, you can remove that field. See
[startup step 1.6](../../docs/runbook.md#16-start-the-proxy-and-verify-health).

## Shutdown and probes

- `terminationGracePeriodSeconds` is `30`.
- The proxy drains in-flight requests for `KEYLEASE_SHUTDOWN_TIMEOUT_MS`
  (`10000` in the ConfigMap) and then flushes pending quota.
- The `preStop` sleep gives the load balancer time to stop routing first, so
  `5 s` preStop plus the `10 s` drain stay below the `30 s` grace period.
- Liveness only checks process health (`/healthz`); it never calls Soroban RPC,
  so an RPC outage does not restart the pod.
- Readiness checks `/readyz`, which fails closed during an RPC outage and
  recovers when cached state is readable again.

## Replicas

`replicas: 1` is deliberate. Every replica must carry the registered
`KEYLEASE_GATEWAY_SECRET`, and local counters are per process. Before scaling
out, read [the two-replica quota guide](../../docs/runbook.md#two-proxy-replicas-and-global-quota)
and the [quota reconciliation runbook](../../docs/runbook.md#3-quota-drift-and-crash-recovery).

## Not included

The example does not add TLS termination, an Ingress, a NetworkPolicy or a
PodDisruptionBudget. Terminate TLS at your ingress and set
`KEYLEASE_TRUST_PROXY` to the exact ingress address or CIDR so forwarded
headers cannot be spoofed; see the
[proxy configuration table](../../README.md#proxy-configuration) and the
[operations runbook](../../docs/runbook.md).
