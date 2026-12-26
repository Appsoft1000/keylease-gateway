# Migrating from static API keys to KeyLease leases

This guide explains how API providers and consumers move from long-lived static
API keys to prepaid, per-lease tokens enforced by `@keylease/proxy` and
`contracts/keylease-core`.

The project is **pre-1.0 and has not been independently audited** (see
[SECURITY.md](../SECURITY.md) and [mainnet-readiness.md](./mainnet-readiness.md)).
Start on Stellar Testnet before accepting real value.

---

## Static API keys vs. KeyLease per-lease tokens

| Dimension | Static API key | KeyLease per-lease token (`kls1.…`) |
| --- | --- | --- |
| **Lifetime** | Typically indefinite until manually rotated or deleted | Bounded twice: token `exp` in the `kls1` payload and on-chain `expires_at` (`--duration`, max `31536000` s / 365 days) |
| **Scope** | Account-wide or manually tagged permissions in a provider database | Bound on chain to one `lease_id`, one `consumer` address, and one `service` id (enforced by proxy when `KEYLEASE_SERVICE_ID` is set; legacy tokens without the optional `service` claim still rely on the on-chain lease's `service`). Per-path scoping is not built in — run one proxy per upstream/service |
| **Quota** | Metered asynchronously in provider databases; overages lead to surprise bills | Prepaid into Soroban escrow (`calls × price_per_call` via SAC token) and enforced on chain (`calls_limit` / `calls_used`) plus per-proxy local counters (`403 quota_exhausted`) and optional `KEYLEASE_RATE_LIMIT_PER_MINUTE` (`429 rate_limited`) |
| **Revocation** | Provider deletes/disables the key in an auth DB | Consumer runs `keylease revoke --lease <id> --secret <key>` (immediately sets `active = false` and refunds unused calls); after expiry/exhaustion anyone can run `keylease settle`. Provider can pause new leases via `set_service_active(..., false)` |
| **Where the secret lives** | Raw API key is stored in provider DB and client env/headers, and often forwarded upstream | Consumer's Stellar secret seed (`S…`) never leaves the client/CLI; clients send a signed `kls1.<payload>.<ed25519 sig>` bearer token; the proxy strips `authorization` by default (`KEYLEASE_FORWARD_AUTH=false`) and forwards `x-keylease-lease-id` and `x-keylease-calls-remaining` |
| **Blast radius** | A leaked key exposes the full account limit/billing cap until noticed | A leaked `kls1` token is capped at that single lease's remaining prepaid `calls_limit` and `exp`, and cannot spend escrow or create new leases (the consumer seed is not in the token) |

---

## Provider checklist

Follow these steps to put `@keylease/proxy` in front of an existing API without
breaking current API-key clients during cutover.

- [ ] **1. Point to `keylease-core` and verify contract config.** Confirm the
  target `KEYLEASE_NETWORK` (`testnet`, `mainnet`, or `local`),
  `KEYLEASE_CONTRACT_ID`, and a funded gateway account (`KEYLEASE_GATEWAY_SECRET`
  matching the contract's `gateway` address so `use_call` commits succeed). See
  [docs/runbook.md](./runbook.md) for the startup checklist.
- [ ] **2. Register your service on chain.** Register a unique `service` id and
  `price_per_call` (in the SAC token's smallest unit, e.g., stroops for XLM).
  Example using `stellar-cli` (**UNVERIFIED** — substitute your network,
  contract id, and provider identity):

  ```bash
  # UNVERIFIED — example contract invocation; replace placeholders for your environment
  stellar contract invoke \
    --id "$KEYLEASE_CONTRACT_ID" \
    --network testnet \
    --source <provider-account> \
    -- register_service \
    --provider <provider-public-key> \
    --service weather-api \
    --price_per_call 1000
  ```

- [ ] **3. Deploy `@keylease/proxy` in front of your upstream API.** Configure
  required and isolation environment variables:
  - `KEYLEASE_UPSTREAM_URL` — internal URL of your existing API
  - `KEYLEASE_CONTRACT_ID` — deployed `keylease-core` contract id
  - `KEYLEASE_NETWORK` — `testnet`, `mainnet`, or `local` (plus
    `KEYLEASE_RPC_URL` if using a dedicated RPC)
  - `KEYLEASE_GATEWAY_SECRET` — registered gateway seed (`S…`) for batched
    `use_call` commits
  - `KEYLEASE_SERVICE_ID` — set to your registered service id (e.g.
    `weather-api`) so leases bought for other services fail with
    `403 lease_service_mismatch`
  - Keep `KEYLEASE_FORWARD_AUTH=false` (default) so the consumer's `kls1` bearer
    token is not forwarded upstream.
- [ ] **4. Verify proxy health and downstream identity headers.**
  - Probe `GET /healthz` and `GET /readyz` (unauthenticated endpoints returning
    `200`).
  - Update your upstream service to trust `x-keylease-lease-id`,
    `x-keylease-calls-remaining`, and `x-request-id` set by the proxy (inbound
    client `x-keylease-*` headers are stripped by the proxy before forwarding).
- [ ] **5. Run a dual-auth migration window, then retire static API keys.**
  - During transition, keep your existing API-key endpoint or route un-migrated
    clients directly while KeyLease consumers enter through `@keylease/proxy`.
  - Once consumers cut over, disable static API-key issuance and remove legacy
    key verification from the upstream.
- [ ] **6. Understand emergency controls.**
  - Pausing a service via `set_service_active(provider, service, false)` stops
    **new** `create_lease` purchases; existing active leases keep working until
    exhausted, revoked, or expired.
  - After leases expire or exhaust their calls, settle them (`keylease settle`)
    to release your earned escrow payout.

---

## Consumer checklists

All CLI commands below are verified against `@keylease/cli` (`packages/cli/src/index.ts`).
When running from a source checkout, replace `keylease` with
`node packages/cli/dist/index.js` after `pnpm build`.

### Server-side clients (backends, workers, API aggregators)

- [ ] **1. Configure network defaults (optional).** Check in or set
  `.keyleaserc.json` (`network`, `rpc`, `contract`, `defaultService`) or export
  `KEYLEASE_NETWORK`, `KEYLEASE_RPC_URL`, and `KEYLEASE_CONTRACT_ID`. CLI flags
  override env vars, which override `.keyleaserc.json`.
- [ ] **2. Dry-run a lease quote before spending funds.**

  ```bash
  keylease acquire --service weather-api --calls 1000 --duration 86400 --dry-run
  ```

- [ ] **3. Acquire a lease and mint a `kls1` session token.**

  ```bash
  keylease acquire --service weather-api --calls 1000 --duration 86400 --secret "$STELLAR_SECRET"
  ```

  Store the consumer Stellar seed (`S…`) in your secrets manager. The runtime
  application only needs the minted `kls1.…` bearer token, not the Stellar seed.
- [ ] **4. Send the token in `Authorization: Bearer …` instead of `X-API-Key` / static tokens.**

  ```bash
  # UNVERIFIED — example HTTP request against your proxy URL
  curl -H "Authorization: Bearer $KEYLEASE_SESSION_TOKEN" https://<proxy-host>/v1/weather
  ```

  Read `x-keylease-calls-remaining` on responses to track remaining quota.
- [ ] **5. Handle renewal and proxy denial codes gracefully.**
  - `401 token_expired` / `403 lease_expired` / `403 quota_exhausted`: run
    `keylease acquire` for a fresh lease, swap `Authorization: Bearer …`, and
    settle the old lease (`keylease settle --lease <id> --secret "$STELLAR_SECRET"`).
  - `429 rate_limited` / `503 verification_unavailable` /
    `503 upstream_unavailable`: honor the `Retry-After` response header before
    retrying.
  - `502 bad_gateway` / `504 gateway_timeout`: upstream failed after lease
    verification; the call remains counted against the lease.

### Browser-free tooling (CLI, scripts, CI/CD jobs)

- [ ] **1. Pre-check or acquire with `--json` for scripts.**

  ```bash
  keylease acquire --service weather-api --calls 100 --duration 3600 --secret "$STELLAR_SECRET" --json
  ```

  Success JSON prints cleanly to stdout; errors with `--json` are written to
  stderr as `{ "error": { "code", "message", "hint?" } }`.
- [ ] **2. Export session variables into a `0600` `.env` file.**

  ```bash
  keylease env --service weather-api --file .env
  set -a; . ./.env; set +a
  ```

  `keylease env` updates `KEYLEASE_SERVICE`, `KEYLEASE_LEASE_ID`,
  `KEYLEASE_CONSUMER`, `KEYLEASE_SESSION_TOKEN`, `KEYLEASE_CALLS_LIMIT`,
  `KEYLEASE_ISSUED_AT`, and `KEYLEASE_EXPIRES_AT`, preserves unrelated variables,
  and enforces `0600` permissions on POSIX systems.
- [ ] **3. Validate tokens locally or against the chain before running jobs.**

  ```bash
  # Offline signature + expiry check (no RPC)
  keylease status --token "$KEYLEASE_SESSION_TOKEN"

  # Full check including on-chain active state, consumer match, and remaining calls
  keylease status --token "$KEYLEASE_SESSION_TOKEN" --check-chain
  ```

- [ ] **4. Manage and clean up CI leases.**
  - Inspect local sessions in `.keylease/sessions.json` and prune expired ones:

    ```bash
    keylease sessions --json
    keylease sessions --prune
    ```

  - Ephemeral CI jobs that finish with unused calls can reclaim escrow
    immediately with `keylease revoke` (single or batch):

    ```bash
    keylease revoke --lease <id>[,<id>...] --secret "$STELLAR_SECRET"
    ```

  - Keep `.keylease/sessions.json` and `.env` git-ignored; never log or commit
    `KEYLEASE_SESSION_TOKEN` or `STELLAR_SECRET`.

---

## Rotation, revocation, and proxy cache visibility

### Rotating credentials without downtime

- **Overlapping leases:** `.keylease/sessions.json` stores an array of leases per
  service. Run `keylease acquire` to buy a new lease before the active one
  expires or runs out of calls, switch clients to the new `kls1` token, and
  settle or revoke the old lease once traffic has drained. No proxy restart is
  required.
- **Short-lived session tokens:** Because `kls1` tokens are verified offline
  using the `consumer` public key in the payload and bound to `lease.consumer`
  on chain, a client with the consumer seed can mint a new token for the same
  `lease_id` (e.g., via `mintSessionToken` from `@keylease/cli/token`) without
  paying for a new on-chain lease.

### Revoking a compromised token or unused lease

To stop access immediately and refund unused calls:

```bash
keylease revoke --lease <id> --secret "$STELLAR_SECRET"
```

`revoke` marks the lease `active = false` and `settled = true` on chain and
transfers the pro-rata unused escrow back to the consumer.

### How quickly `@keylease/proxy` sees revocation

`@keylease/proxy` caches on-chain `LeaseState` reads (`get_lease` simulations) in
memory per proxy instance (`LeaseVerifier` in `packages/proxy/src/verifier.ts`):

- **TTL bound:** Cached lease entries expire after
  `min(KEYLEASE_CACHE_TTL_MS, lease.expiresAt * 1000 - now)`.
  `KEYLEASE_CACHE_TTL_MS` defaults to **`30000` ms (30 seconds)**.
- **Propagation delay:** An instance that already cached the lease as active
  continues admitting requests against it until that cache entry expires (up to
  **`KEYLEASE_CACHE_TTL_MS`**, 30 s by default). Once expired, the next request
  triggers a single-flight `get_lease` simulation, reads `active: false`, and
  returns `403 lease_inactive`.
- **Negative cache and restarts:** Missing-lease denials (`403 lease_not_found`)
  are cached separately for `min(KEYLEASE_CACHE_TTL_MS, 5000)` ms (5 s max).
  Restarting a proxy instance clears its in-memory `cache`, `denialCache`, and
  local call counters immediately (see [docs/runbook.md](./runbook.md) for safe
  restart procedures).
- **Tuning:** If your security policy requires tighter revocation propagation,
  lower `KEYLEASE_CACHE_TTL_MS` (for example `5000` for a 5 s worst-case cache
  window) at the cost of more frequent Soroban RPC read simulations.

---

## Related documentation

- [README](../README.md) — architecture overview, CLI reference, and proxy configuration
- [Architecture and threat model](./architecture.md) — trust boundaries and token verification sequence
- [Proxy operations runbook](./runbook.md) — startup, 5xx diagnostics, quota drift, and gateway rotation
- [Troubleshooting guide](./troubleshooting.md) — exact CLI, contract, and proxy error codes
