# Local development guide

This guide takes you from a fresh checkout to a built CLI, a running proxy, and
the test suites used by CI. Run the commands from the repository root unless a
step says otherwise.

## Prerequisites

| Tool | Required version | Used for |
| --- | --- | --- |
| Node.js | `>=20.11.0` | CLI, proxy, tests, and workspace scripts |
| pnpm | `12.3.4` | Workspace install and scripts |
| Rust | Stable toolchain | Soroban contract tests and builds |
| Rust target | `wasm32v1-none` | Compiling the Soroban contract to WebAssembly |
| `stellar-cli` | `30.0.0` or newer | Building the Soroban contract |

The Node and pnpm versions are declared in the root `package.json`. Rust is
configured by `contracts/keylease-core/rust-toolchain.toml`, which selects
the stable channel and the `wasm32v1-none` target. The contract uses
`soroban-sdk 30.0.0`; the repository's contributor instructions require
`stellar-cli 30.0.0+`.

Check your installed tools:

```bash
node --version
corepack pnpm --version
rustc --version
cargo --version
stellar --version
rustup target list --installed
```

Enable Corepack if pnpm is not available:

```bash
corepack enable
corepack prepare pnpm@12.3.4 --activate
```

## Install dependencies and build

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
```

The workspace contains `packages/cli` and `packages/proxy`. Build emits
their JavaScript and TypeScript declaration files into each package's
`dist/` directory. The proxy consumes the CLI's emitted types, so use the
root build before running the complete typecheck.

Check the CLI build:

```bash
node packages/cli/dist/index.js --help
node packages/cli/dist/index.js --version
```

## Root workspace commands

These are the scripts declared in the root `package.json`. Run them from the
repository root.

| Purpose | Command | Notes |
| --- | --- | --- |
| Install dependencies | `pnpm install --frozen-lockfile` | Installs the exact workspace lockfile |
| Build packages | `pnpm build` | Builds CLI and proxy |
| Typecheck | `pnpm typecheck` | Builds first, then runs package typechecks |
| Lint | `pnpm lint` | Runs ESLint across the repository; warnings fail (`--max-warnings 0`) |
| Tests | `pnpm test` | Runs package Vitest suites and script tests |
| Watch tests | `pnpm test:watch` | Runs package test watchers in parallel; stop with Ctrl+C |
| Benchmarks | `pnpm benchmark` | Runs proxy benchmarks and prints the baseline report |
| Clean outputs | `pnpm clean` | Removes package dist, coverage, and TypeScript build-info outputs |
| Contract tests | `pnpm contract:test` | Runs `cargo test` for `contracts/keylease-core` |
| Contract build | `pnpm contract:build` | Builds the Soroban contract with `stellar contract build` |
| End-to-end test | `pnpm test:e2e` | Runs the scripted proxy flow against a simulated Soroban network |
| Testnet deployment | `pnpm deploy:testnet` | Deploys and initializes contracts and demo state on Stellar Testnet; this performs real network transactions |
| Commit message check | `pnpm commitlint --from HEAD~1 --to HEAD` | Validates the latest commit message against Conventional Commits rules |

For a normal TypeScript-only change, run:

```bash
pnpm lint
pnpm typecheck
pnpm test
```

For contract changes, also run:

```bash
pnpm contract:test
pnpm contract:build
```

The contract commands need the Rust toolchain, target, and `stellar-cli`.
The end-to-end test uses a simulated network and does not deploy to Testnet.

## Run the proxy locally

The proxy requires an upstream API URL and a KeyLease contract ID. It can
connect to a local Soroban RPC endpoint or to the deployed Stellar Testnet
contract.

First build the workspace:

```bash
pnpm install --frozen-lockfile
pnpm build
```

### Option A: local Soroban network

Start a local Soroban network and deploy/initialize `keylease-core` there
using your local Stellar tooling. In terminal one, configure the proxy with
the local RPC endpoint and the contract ID produced by your deployment:

```bash
export KEYLEASE_NETWORK=local
export KEYLEASE_RPC_URL=http://localhost:8000/soroban/rpc
export KEYLEASE_CONTRACT_ID=YOUR_LOCAL_CONTRACT_ID
export KEYLEASE_UPSTREAM_URL=http://localhost:3000
export PORT=8080
pnpm --filter @keylease/proxy start
```

Replace `YOUR_LOCAL_CONTRACT_ID` with the deployed local contract address.
The example assumes your protected local API listens on port `3000`. Start
that API separately.

### Option B: Stellar Testnet

The repository includes a deployed Testnet contract ID. Configure the proxy
to use it and point the upstream URL at an API you control:

```bash
export KEYLEASE_NETWORK=testnet
export KEYLEASE_RPC_URL=https://soroban-testnet.stellar.org
export KEYLEASE_CONTRACT_ID=CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC
export KEYLEASE_UPSTREAM_URL=https://api.example.com
export PORT=8080
pnpm --filter @keylease/proxy start
```

Replace `https://api.example.com` with your protected upstream API. The
Testnet contract is public, but requests still need a valid KeyLease session
token for an active lease on that contract.

For local experimentation, omitting `KEYLEASE_GATEWAY_SECRET` disables
on-chain quota commits; quota is then tracked only in that proxy process.
Production operators should configure the registered gateway secret so
accepted calls are committed on chain. Treat that seed as a secret: inject it
through a secret manager or a protected environment, never commit it or paste
it into shell history.

### Check the running proxy

In another terminal:

```bash
curl -i http://localhost:8080/healthz
curl -i http://localhost:8080/readyz
```

`/healthz` is a process health check. `/readyz` checks whether the verifier
has reachable or cached lease state. These endpoints do not require a session
token and are not forwarded to the upstream API.

To send a protected request, acquire or use a valid session token for a lease
on the same network and contract, then call the proxy:

```bash
curl -i \
  -H "Authorization: Bearer $KEYLEASE_SESSION_TOKEN" \
  http://localhost:8080/v1/weather
```

Set `KEYLEASE_SESSION_TOKEN` from the CLI's acquire/session workflow. Do not
commit tokens, Stellar secret seeds, `.env` files, or other credentials.

## More help

- [Proxy configuration reference](../README.md#proxy-configuration)
- [Proxy operations runbook](./runbook.md)
- [Troubleshooting guide](./troubleshooting.md)
- [Contributing guide](../CONTRIBUTING.md)
