# CLI configuration file

The KeyLease CLI reads an optional `.keyleaserc.json` from the current working
directory once per invocation. The file configures the CLI's network, Soroban
RPC endpoint, contract ID, and default service. If the file is missing, the
CLI continues with environment variables, command-line flags, and built-in
defaults.

## Supported schema

The file must contain one JSON object. All four properties are optional, but
when present each value must be a non-empty string.

| Key | Type | Example | Environment equivalent | Built-in default |
| --- | --- | --- | --- | --- |
| `network` | string | `"testnet"` | `KEYLEASE_NETWORK` | `"testnet"` |
| `rpc` | string | `"https://soroban-testnet.stellar.org"` | `KEYLEASE_RPC_URL` | Selected network's RPC endpoint |
| `contract` | string | `"CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC"` | `KEYLEASE_CONTRACT_ID` (also accepts `KEYLEASE_CONTRACT`) | Unset |
| `defaultService` | string | `"weather-api"` | `KEYLEASE_SERVICE` | Unset |

The `network` value must be one of the following:

| Value | Network | Default Soroban RPC endpoint |
| --- | --- | --- |
| `testnet` | Stellar Testnet | `https://soroban-testnet.stellar.org` |
| `mainnet` | Stellar Mainnet | `https://mainnet.sorobanrpc.com` |
| `local` | Standalone/local network | `http://localhost:8000/soroban/rpc` |

The `rpc` property overrides the selected network's default RPC endpoint.
The `contract` property supplies the `keylease-core` contract ID. The
`defaultService` property supplies the service ID when a command supports
`--service` and that flag is omitted (for example, `acquire` and `env`).

## Minimal example

Create `.keyleaserc.json` in the directory from which you run `keylease`:

```json
{
  "network": "testnet",
  "contract": "CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC",
  "defaultService": "weather-api"
}
```

Add `rpc` only when you need to override the endpoint selected by `network`:

```json
{
  "network": "local",
  "rpc": "http://localhost:8000/soroban/rpc",
  "contract": "YOUR_LOCAL_CONTRACT_ID",
  "defaultService": "weather-api"
}
```

Do not put Stellar secret seeds, session tokens, or other credentials in this
file. It is intended for non-secret configuration and may be checked into
version control when appropriate.

## Configuration precedence

For each setting, KeyLease resolves the first value supplied by the following
sources, from highest to lowest priority:

1. **Command-line flag** — `--network`, `--rpc`, `--contract`, or
   `--service`.
2. **Environment variable** — `KEYLEASE_NETWORK`, `KEYLEASE_RPC_URL`,
   `KEYLEASE_CONTRACT_ID` (or the compatibility alias
   `KEYLEASE_CONTRACT`), or `KEYLEASE_SERVICE`.
3. **Configuration file** — the corresponding property in
   `.keyleaserc.json`.
4. **Built-in default** — `network` defaults to `testnet`; `rpc`,
   `contract`, and `service` are otherwise unset. When `rpc` is unset,
   the selected network's default endpoint is used by the Soroban client.

The `defaultService` file property maps to `KEYLEASE_SERVICE` and is
overridden by `--service`. It does not remove the requirement to supply a
service when neither the file, environment, nor command line provides one.

## Validation and errors

The CLI validates the file before using its values:

- **Invalid JSON:** reported as an `invalid_config` error naming the file and
  including the JSON parser detail.
- **Wrong top-level type:** the top-level value must be a JSON object.
  Arrays, strings, numbers, booleans, and `null` are rejected.
- **Unknown keys:** unsupported properties are rejected. The error names the
  unknown key or keys and lists the supported keys: `network`, `rpc`,
  `contract`, and `defaultService`.
- **Wrong value types:** every supplied property must be a non-empty string.
  Numbers, booleans, `null`, arrays, objects, and empty or whitespace-only
  strings are rejected.
- **Unsupported network:** an unknown `network` value is rejected with an
  `invalid_option` error listing the accepted network names.

A missing `.keyleaserc.json` is not an error. Other file read failures, such
as permission errors, are reported as `invalid_config`; they are not silently
ignored. Configuration and usage errors use CLI exit code `2`.

The `help` and `--version` commands do not load the configuration file, so
they remain available even when the file is invalid.

See the [CLI reference](../README.md#cli-reference) for command and option
details.
