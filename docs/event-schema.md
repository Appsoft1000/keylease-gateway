# Contract event schema

Every event the `keylease-core` contract publishes: its topics, its data
payload, when it fires and how to decode it. The source of truth is
[`contracts/keylease-core/src/lib.rs`](../contracts/keylease-core/src/lib.rs);
`scripts/event-schema-doc.test.mjs` fails when this page and the source
disagree on an event's name or on its number of topics or data fields.

## Current event version

**Event schema version: 1**, as published by contract source version `0.5.0`.

The version is not carried by every event. Only `admin_proposed`,
`admin_changed`, `gateway_proposed` and `gateway_changed` put it on the wire,
as a leading `1u32` in their data. All other events have no version field, so
an indexer must not strip or expect a leading `1` on them. For those, call the
contract's `version()` view to learn which contract version is deployed.

A deployed contract may run older code than this source. The public testnet
contract in [`deployments.json`](../deployments.json) predates `0.5.0`, so it
may not publish every event listed here.

## Encoding

- The first topic is always the event name, as a `Symbol`.
- Data written as `(a, b)` is a tuple and arrives as an `ScVal` vector, in the
  order shown. Data written as a single `name: Type` arrives as that bare value,
  not as a one-element vector. Data written as `{ a, b }` is a map with `Symbol`
  keys.
- Amounts are `i128` in the escrow token's smallest unit (stroops for the native
  SAC). Timestamps are the ledger close time in Unix seconds.

`scValToNative` from `@stellar/stellar-sdk` converts the types like this:

| Contract type | JavaScript value |
| --- | --- |
| `Symbol`, `String`, `Address` | `string` |
| `u32` | `number` |
| `u64`, `i128` | `bigint` |
| `bool` | `boolean` |
| `BytesN<32>` | bytes (`Buffer` / `Uint8Array`) |
| tuple | array |
| map | object |

## Events

| Event | Topics | Data |
| --- | --- | --- |
| `init` | `(init, admin: Address)` | `timestamp: u64` |
| `gateway` | `(gateway, new_gateway: Address)` | `timestamp: u64` |
| `gateway_proposed` | `(gateway_proposed, admin: Address, new_gateway: Address)` | `(event_version: u32, timestamp: u64)` |
| `gateway_changed` | `(gateway_changed, new_gateway: Address)` | `(event_version: u32, timestamp: u64)` |
| `admin_proposed` | `(admin_proposed, admin: Address, new_admin: Address)` | `(event_version: u32, timestamp: u64)` |
| `admin_changed` | `(admin_changed, new_admin: Address)` | `(event_version: u32, timestamp: u64)` |
| `paused` | `(paused, admin: Address)` | `paused: bool` |
| `unpaused` | `(unpaused, admin: Address)` | `paused: bool` |
| `contract_updated` | `(contract_updated, admin: Address)` | `{ new_wasm_hash: BytesN<32>, previous_version: String }` |
| `service_registered` | `(service_registered, provider: Address)` | `(service: String, price_per_call: i128)` |
| `lease_created` | `(lease_created, consumer: Address, lease_id: u64)` | `(service: String, calls_limit: u32, price_paid: i128)` |
| `calls_committed` | `(calls_committed, consumer: Address, lease_id: u64)` | `(calls_used: u32, remaining: u32)` |
| `lease_revoked` | `(lease_revoked, consumer: Address, lease_id: u64)` | `refund: i128` |
| `lease_settled` | `(lease_settled, provider: Address, lease_id: u64)` | `(payable: i128, refund: i128)` |

## When each event fires

Events are published only by successful invocations; a failed call publishes
nothing.

| Event | Fires when |
| --- | --- |
| `init` | `init` configures the contract. Once per contract |
| `gateway` | `set_gateway` replaces the gateway immediately, without a handover |
| `gateway_proposed` | `propose_gateway` nominates a gateway. The active gateway has not changed yet |
| `gateway_changed` | The nominee calls `accept_gateway` and becomes the gateway |
| `admin_proposed` | `propose_admin` nominates an admin. The active admin has not changed yet |
| `admin_changed` | The nominee calls `accept_admin` and becomes the admin |
| `paused` | `set_paused(true)`. The data is always `true`. Also fires if the contract was already paused |
| `unpaused` | `set_paused(false)`. The data is always `false`. Also fires if the contract was not paused |
| `contract_updated` | `upgrade` installs a new wasm hash. `previous_version` is the version that ran the upgrade |
| `service_registered` | `register_service` creates a service, or its owner calls it again to re-price or reactivate it |
| `lease_created` | `create_lease` moves the full price into escrow and stores the lease |
| `calls_committed` | `use_call` commits served calls. `calls_used` is the lease's running total, not the size of this commit |
| `lease_revoked` | `revoke`, `revoke_expired_lease` or `revoke_many` closes a lease; one event per lease |
| `lease_settled` | `settle` or `settle_many` pays out an expired or exhausted lease; one event per settled lease |

Notes for indexers:

- `set_service_active` publishes no event. Read `get_service` to see whether a
  service is active.
- `lease_revoked` carries only the refund. The provider's share is the lease's
  `price_paid` minus `refund`.
- `lease_settled` is indexed by provider, while the other lease events are
  indexed by consumer. Join them on `lease_id`.
- Escrow transfers also make the token contract publish its own events in the
  same transaction. Filter by the KeyLease contract id to leave them out.

## Decoding example

This reads `calls_committed` events over Soroban RPC and decodes them. RPC
servers keep only a recent window of events, so an indexer has to poll and store
what it needs.

```js
import { rpc, scValToNative, xdr } from '@stellar/stellar-sdk';

export function decodeCallsCommitted(event) {
  const [name, consumer, leaseId] = event.topic.map((topic) => scValToNative(topic));
  if (name !== 'calls_committed') throw new Error(`unexpected event: ${name}`);
  const [callsUsed, remaining] = scValToNative(event.value);
  return { consumer, leaseId, callsUsed, remaining };
}

export async function readCallsCommitted(rpcUrl, contractId, startLedger) {
  const server = new rpc.Server(rpcUrl);
  const { events } = await server.getEvents({
    startLedger,
    filters: [
      {
        type: 'contract',
        contractIds: [contractId],
        // name, any consumer, any lease id
        topics: [[xdr.ScVal.scvSymbol('calls_committed').toXDR('base64'), '*', '*']],
      },
    ],
    limit: 100,
  });
  return events.map(decodeCallsCommitted);
}
```

A decoded event looks like this. `leaseId` is a `bigint`; convert it to a string
before passing it to `JSON.stringify`.

```js
{ consumer: 'G...', leaseId: 1n, callsUsed: 3, remaining: 22 }
```

## Changing an event

Adding an event is a minor contract version bump. Removing or renaming one, or
changing its topics or data, breaks indexers: update this page in the same pull
request, and add an entry to [CHANGELOG.md](../CHANGELOG.md) that says what an
indexer must change.
