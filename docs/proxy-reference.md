# Proxy reference

The `keylease-proxy` package exposes a Prometheus scrape endpoint at `/metrics`
when `KEYLEASE_METRICS_ENABLED=true`. Metrics are **disabled by default**, and
`/metrics` is not registered at all when the flag is off.

`/metrics` is unauthenticated like `/healthz` and `/readyz`, but it is separate
from the proxied catch-all routes so scrapes are not counted in
`keylease_requests_total` and never consume lease quota.

## Error codes

Every error body the proxy generates carries a stable `error` code. With
`KEYLEASE_PROBLEM_JSON=true` the same code becomes the RFC 9457 `type` suffix
(`https://keylease.dev/problems/<code>`) and the body switches to
`application/problem+json`.

The table lists every code emitted by `packages/proxy/src`. The "Retryable"
column says whether repeating the same request can succeed without changing the
token or lease; a request that reaches the upstream may still consume one call
even when it fails.

| Error code | HTTP status | Retryable | Conditions |
| --- | --- | --- | --- |
| `missing_token` | 401 | no | The protected route received no `Authorization` header. |
| `invalid_authorization` | 401 | no | The header is not exactly one `Bearer <token>` value (for example `Basic`, an empty value, or two tokens). |
| `invalid_token` | 401 | no | The session token is malformed or its ed25519 signature does not verify. |
| `token_expired` | 401 | no | The token's `exp` has passed, or its `iat` is in the future beyond the 60-second clock-skew allowance. |
| `token_lifetime_exceeded` | 401 | no | `exp - iat` exceeds the 365-day maximum token lifetime. |
| `token_lease_mismatch` | 403 | no | The token's `exp` does not match the resolved lease's `expires_at`. |
| `lease_not_found` | 403 | no | The lease id in the token does not exist on chain (`Error(Contract, #5)`); this denial is cached for at most 5 seconds. |
| `verification_unavailable` | 503 | yes | The lease state could not be read over Soroban RPC and no cached state is usable; the proxy fails closed. Also returned by `/readyz` when the verifier has no cached, reachable state. |
| `lease_inactive` | 403 | no | The lease has been revoked or already settled. |
| `lease_expired` | 403 | no | Ledger time is at or past the lease's `expires_at`. |
| `consumer_mismatch` | 403 | no | The token's `consumer` is not the lease's stored consumer. |
| `quota_exhausted` | 403 | no | `max(on-chain calls_used, local counter)` has reached `calls_limit`. |
| `lease_service_mismatch` | 403 | no | `KEYLEASE_SERVICE_ID` is configured and differs from the lease's service. |
| `rate_limited` | 429 | yes | The per-lease token bucket is empty (`KEYLEASE_RATE_LIMIT_PER_MINUTE`); quota is not consumed. |
| `concurrent_limit_exceeded` | 429 | yes | `KEYLEASE_MAX_CONCURRENT_PER_LEASE` in-flight requests already exist for the lease; quota is not consumed. |
| `overloaded` | 503 | yes | `KEYLEASE_MAX_INFLIGHT` concurrent proxied requests already exist; the request is shed before verification, so quota is not consumed. |
| `method_not_allowed` | 405 | no | The HTTP method is not in `KEYLEASE_ALLOWED_METHODS` (default `GET,POST,PUT,PATCH,DELETE`; `HEAD` follows `GET`, `OPTIONS` is always accepted). Rejected before verification with an `Allow` header listing the accepted methods. |
| `upgrade_required` | 426 | no | The request asks for a protocol upgrade (`Connection: Upgrade`, e.g. WebSocket); rejected before verification. |
| `upstream_unavailable` | 503 | yes | The upstream circuit breaker is open, or half-open with a probe already in flight; quota is not consumed. |
| `payload_too_large` | 413 | no | The request body exceeds `KEYLEASE_MAX_BODY_BYTES`. |
| `bad_gateway` | 502 | yes (charges quota) | The upstream fetch threw; the lease call was already admitted and stays consumed. |
| `gateway_timeout` | 504 | yes (charges quota) | `KEYLEASE_UPSTREAM_TIMEOUT_MS` or `KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS` elapsed; the admitted call stays consumed. |
| `request_timeout` | 408 | yes | The inbound request was not fully received within `KEYLEASE_REQUEST_TIMEOUT_MS`; verification never ran, so quota is not consumed. |
| `Request Header Fields Too Large` | 431 | no | The HTTP parser rejected the request with `HPE_HEADER_OVERFLOW`. |
| `Bad Request` | 400 | no | Any other HTTP parser client error. |

Framework-generated responses have no proxy error code and are outside the
table: an unmatched method or path gets Fastify's `404`, and an unexpected
exception gets Fastify's `500` body
`{"statusCode":500,"error":"Internal Server Error","message":"..."}`. Upstream
`4xx`/`5xx` responses are forwarded with the upstream's own body and are not
proxy codes either.

### Example error responses

Default body (`KEYLEASE_PROBLEM_JSON` unset or `false`):

```json
{
  "error": "quota_exhausted",
  "message": "lease quota exhausted (25 calls spent)"
}
```

RFC 9457 body (`KEYLEASE_PROBLEM_JSON=true`):

```json
{
  "type": "https://keylease.dev/problems/quota_exhausted",
  "title": "Quota exhausted",
  "status": 403,
  "detail": "lease quota exhausted (25 calls spent)"
}
```

The legacy body has no `statusCode` field; read the HTTP status line instead.
The `message` text is human-readable and may change; branch on `error`/`type`.

### Retry-After guidance

Only `429` and `503` responses carry a `Retry-After` header, in whole seconds:

| Response | `Retry-After` value |
| --- | --- |
| `429 rate_limited` | Seconds until at least one token refills, rounded up (minimum 1). With `KEYLEASE_RATE_LIMIT_PER_MINUTE=10` a full bucket refills one token every 6 seconds. |
| `429 concurrent_limit_exceeded` | Always `1`. |
| `503 overloaded` | Always `1`. |
| `503 upstream_unavailable` | Remaining circuit-breaker cooldown, rounded up (minimum 1). |
| `503 verification_unavailable` | `ceil(min(KEYLEASE_CACHE_TTL_MS, 30000) / 1000)`, minimum 1 — 30 seconds with the default 30-second cache TTL. `/readyz` uses the same value. |

Clients should wait at least the advertised time before retrying. Retrying a
`502`/`504` has no `Retry-After` header and costs another lease call because
admission already consumed quota. Verifier denials and `503 overloaded` /
`upstream_unavailable` responses are sent with `Cache-Control: no-store` so
shared caches never replay a per-token decision.

## Prometheus metrics

The endpoint serves the Prometheus text exposition format
(`text/plain; version=0.0.4; charset=utf-8`). The following metrics are
exported:

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `keylease_requests_total` | counter | `service`, `outcome` | Total requests received by the proxy, partitioned by configured service id and outcome |
| `keylease_requests_allowed_total` | counter | none | Requests that passed lease verification and were forwarded upstream |
| `keylease_requests_denied_total` | counter | `error` | Requests rejected by the circuit breaker or lease verifier, partitioned by denial reason |
| `keylease_cache_hits_total` | counter | none | Lease-state cache hits served without an RPC read |
| `keylease_cache_misses_total` | counter | none | Lease-state cache misses that required verification or an RPC read |
| `keylease_upstream_latency_seconds` | histogram | `le` | Time from starting the upstream fetch until response headers arrive (or the fetch fails), in seconds |
| `keylease_quota_flush_successes_total` | counter | none | Successful on-chain quota commits; exported only when an on-chain quota sink is configured |
| `keylease_quota_flush_failures_total` | counter | none | Failed on-chain quota commits whose calls were requeued; exported only when an on-chain quota sink is configured |
| `keylease_quota_pending_calls` | gauge | none | Calls buffered locally and not yet committed on chain; exported only when an on-chain quota sink is configured |
| `keylease_quota_pending_leases` | gauge | none | Distinct leases with calls pending in the current batch; exported only when an on-chain quota sink is configured |

### `keylease_requests_total{service,outcome}` values

`service` is the fixed service id for this proxy process: the configured
`metricsServiceId` option, otherwise the verifier's `serviceId`, otherwise
`default`. Its cardinality is one per process.

`outcome` is one of:

- `allowed` — passed verification and reached the upstream
- `preflight` — answered as a CORS preflight without upstream access
- `overloaded` — rejected with `503 overloaded` by the in-flight cap
- `method_not_allowed` — rejected with `405 method_not_allowed` before verification
- `upgrade_required` — rejected with `426 upgrade_required`
- `upstream_unavailable` — rejected fast by the open/half-open circuit breaker
- `bad_gateway` / `gateway_timeout` — upstream fetch failed or timed out
- Any verifier denial reason listed below

### `keylease_requests_denied_total{error}` values

`error` is the denial reason returned in the JSON error body. It can be:

- Verifier denials: `missing_token`, `invalid_authorization`, `invalid_token`,
  `token_expired`, `token_lifetime_exceeded`, `token_lease_mismatch`,
  `lease_not_found`, `verification_unavailable`, `lease_inactive`,
  `lease_expired`, `consumer_mismatch`, `quota_exhausted`,
  `lease_service_mismatch`, `rate_limited`
- Circuit breaker fail-fast: `upstream_unavailable`

A label value only gets a series after at least one request was denied with
that reason.

### `keylease_upstream_latency_seconds` buckets

The histogram uses the fixed bucket boundaries `0.005`, `0.01`, `0.025`,
`0.05`, `0.1`, `0.25`, `0.5`, `1`, `2.5`, `5` and `10` seconds, plus `+Inf`.
It exports the standard `_bucket`, `_sum` and `_count` series for allowed
requests that reached the upstream, including failed or timed-out fetches.

## Enabling and scraping

Start the proxy with metrics enabled:

```bash
KEYLEASE_METRICS_ENABLED=true keylease-proxy
```

Verify the output locally:

```bash
curl -sS "http://${HOST:-127.0.0.1}:${PORT:-8080}/metrics" | grep '^keylease_'
```

Example Prometheus scrape configuration:

```yaml
scrape_configs:
  - job_name: keylease-gateway
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['proxy:8080']
```

The quota metrics (`keylease_quota_*`) appear once `KEYLEASE_GATEWAY_SECRET` is
configured and the proxy has an active on-chain quota sink.
