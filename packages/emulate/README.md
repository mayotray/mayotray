# @mayotray/emulate

Test a REST integration without a server. This primitive turns one explicit request and a snapshot into an HTTP-style response, a new snapshot, a sparse diff and webhook intents. It never contacts a provider. The same zero-import Wasm runs in a browser, Node or Bun.

## Install

```sh
pnpm add @mayotray/emulate
# or
npm install @mayotray/emulate
```

## Create and confirm an invoice

```ts
import { createEmulate, emulateRef, selectEmulate, stripeBlueprint, stripeSeed } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";

const api = createEmulate({ wasm: loadEmulateWasm() });
const ctx = { clockMs: "1000", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const initial = api.init({ ctx, blueprint: stripeBlueprint, seed: stripeSeed });
const headers = (value: string) => [
  { key: "authorization", value: "Bearer mock-stripe" }, { key: "idempotency-key", value },
];
const created = api.apply({
  ...initial, ctx, baseTx: "0",
  edits: [{ op: "request", request: {
    service: "stripe", method: "POST", path: "/v1/payment_intents", headers: headers("create"),
    body: [
      { key: "id", value: { kind: "text", value: "inv1" } },
      { key: "amount", value: { kind: "i64Decimal", value: "2500" } },
      { key: "currency", value: { kind: "text", value: "USD" } },
    ],
  } }],
});
const confirm = { op: "request", request: {
  service: "stripe", method: "POST", path: "/v1/payment_intents/inv1/confirm", headers: headers("confirm"),
} } as const;
const input = { state: created.state, ctx, edits: [confirm] };
const plan = api.preview(input);
if (plan.response.status !== 200) throw new Error(plan.response.error);
const paid = api.apply({ ...input, baseTx: created.state.tx });
console.log(paid.events[0]?.type); // invoice.paid
const amount = emulateRef("field", "stripe.invoices/inv1#amount");
console.log(selectEmulate(paid.state, amount)); // { kind: "i64Decimal", value: "2500" }
```

Browser hosts pass their own bytes or `WebAssembly.Module` to `createEmulate`; `emulateWasmUrl` locates the packaged binary. The root does not read files. Install the Blood source with:

```sh
blood pkg add --path blood/mayotray_emulate --name mayotray.emulate github:mayotray/mayotray@v0.4.0
```

## Author a provider with JSON, not handlers

An agent can write a complete fixture as data. Save this object, parse it in the host and pass its two properties alongside `ctx` to `api.init`. No new Blood code, TypeScript handler, compilation or network connection is needed. The `courier` API below accepts a parcel identifier, copies a rate from a typed input, rejects duplicate inserts, and emits an event with a delivery intent.

```json
{
  "blueprint": {
    "services": [{
      "id": "courier",
      "version": 1,
      "inputs": ["rate"],
      "authSchemes": [{ "id": "bearer", "kind": "bearer" }],
      "collections": [{
        "id": "parcels",
        "primaryKey": "id",
        "fields": [{ "key": "id", "type": "id" }, { "key": "cost", "type": "positive" }]
      }],
      "routes": [{
        "id": "ship",
        "method": "POST",
        "path": "/parcels",
        "auth": "bearer",
        "scopes": ["ship"],
        "idempotent": true,
        "body": [{ "key": "id", "type": "id" }],
        "steps": [
          { "op": "insert", "collection": "parcels", "fields": [
            { "key": "id", "source": "body.id" }, { "key": "cost", "source": "input.rate" }
          ] },
          { "op": "emit", "event": "parcel.created" },
          { "op": "respond", "status": 201 }
        ]
      }],
      "subscriptions": [{
        "id": "dispatch", "events": ["parcel.created"], "target": "https://example.invalid/dispatch"
      }]
    }]
  },
  "seed": {
    "tokens": [{ "service": "courier", "id": "test", "opaqueValue": "mock-courier", "scopes": ["ship"] }],
    "inputs": [{ "service": "courier", "name": "rate", "value": { "kind": "i64Decimal", "value": "450" } }]
  }
}
```

1. Give each service an ID and a positive version. Use ASCII letters, digits, `_` and `-` for IDs (1–64 characters); events can join IDs with dots. Declare collections with a primary key and `id`, `text`, `i64`, `positive`, `boolean` or `scalar` rules. Add `optional: true` for non-required fields. Seed rows, sequences, singletons, inputs, grants and mock tokens separately. A new blueprint needs a new world.
2. Declare literal or `:parameter` paths and the method. Use separate lists of `{key,value}` pairs for lowercase headers and query strings. Request bodies are fields with tagged Link values, not raw JSON objects. For the example, send `POST /parcels`, `authorization: Bearer mock-courier`, a fresh `idempotency-key` and `[{"key":"id","value":{"kind":"text","value":"p1"}}]`.
3. Order the steps. `lookup`, `insert`, `upsert`, `patch` and `remove` address rows; `list` handles filtering, sorting, `limit` and `cursor`. `guard` compares sources, `increment` advances a sequence, `transition` follows a declared state-machine edge. Use sources such as `params.id`, `body.id`, `row.cost`, `input.rate` or `seq.number`, or supply a literal `value`. `emit` and `respond` default to the current row. End every route with `respond`.
4. Define outbound subscriptions and, separately, inbound `WEBHOOK` routes with an event name as `path` and an `attested` auth scheme. After host verification submit an `ingestWebhook` edit with `service`, `event`, `headers`, `body` and `attestation: { verified: true, scheme }`. Record outbound attempts with `{ op: "recordDelivery", service, deliveryId, result: { status, success } }`.
5. Wire Link at a pinned revision. A host maps an upstream scalar into `{ op: "bindInput", service: "courier", name: "rate", value }` for `emulateRef("input", "courier/rate")`. Bind `emulateRef("field", "courier.parcels/p1#cost")` to a downstream input. After committing, plan with `sourceRev` and `changes: [...diff.changedInputs, ...diff.recomputedDependents]`; read the matching scalar with `selectEmulate(state, element)` at that same revision. `event` and `delivery` selectors take `service/id` and project text. Preserve `blank`, `text`, `bool`, `floatBits`, `i64Decimal` and `errorCode`; never substitute display text for a structured error.

## Reference worlds

These small, forkable fixtures exercise selected behaviors, not provider wire compatibility. All authorize with lowercase `authorization` and test-only bearer labels.

| Blueprint and seed | Scenario |
| --- | --- |
| `stripeBlueprint`, `stripeSeed` | `Bearer mock-stripe`. Create, confirm and `POST /v1/refunds` with the same body `id`, using distinct idempotency keys. Confirm emits `invoice.paid`; refund emits `charge.refunded`. Bind `price` before calling `POST /v1/quote`. |
| `githubBlueprint`, `githubSeed` | `Bearer mock-github`. `POST /repos/mayotray/demo/issues` with text `id` and `title`. List with `GET` and optional `state`, `cursor`, `limit`; order is by generated issue number. `PATCH …/:id` with `label`, or `POST …/:id/close` and `…/:id/reopen`. The `issues.closed` webhook accepts `id` and the `github_signature` attestation. |
| `slackBlueprint`, `slackSeed` | `Bearer mock-slack`. `POST /api/conversations/create` with `id` and `name`, then `POST /api/chat/postMessage` with `id`, `channel` and `text`. The `sender` input supplies the author. `message.posted` queues an archive delivery. `GET /api/conversations/history` filters by `channel`. |

## Limits and replay

Use up to eight services and 32 steps per route. A path is `/` or a sequence of slash-separated IDs; trailing slashes, percent encoding, query strings, dots and backslashes are refused. Parameter names can appear only once. Header names are case-insensitive, with duplicate names rejected. Declare all custom headers in lowercase. `list` compares a declared filter field with its same-named query parameter and orders by `sort` then primary key. The cursor is the last returned primary key; supply it to continue. Page size defaults to 20 and cannot exceed 64.

The default `maxRows` and `maxEvents` per service are 256 and 128. The entire snapshot is capped at 1 MiB. An idempotent route requires an `idempotency-key` of 1–255 visible ASCII characters (no spaces). Pass a Pipeline command key such as `inv1/charge/1/action` unchanged. Each service retains up to 32 keys per world, evicting the oldest by explicit creation time, then key. A key expires at creation plus `ttlMs` (default one day).

Each retry must pass the current route's authentication and scope checks. A rotated bearer token can replay a response within the same grant; tokens without a grant share the service's ungranted scope. The fingerprint stores the normalized request without `authorization`, not a hash. Older snapshots may still contain the original header. If a service has grants, keep the old token record (it can be expired) so its grant can be identified. Use only test data. Reusing an unexpired key with a different grant or request returns 409. Events and delivery IDs are local to a service and world; scope external deduplication by document and originating revision, especially across resets and branches.

## Simulation and history

`apply` and `preview` take **one edit**. Preview returns the hypothetical mutation plus `audit` and commits nothing. HTTP rejections and identical idempotency replays return a response with an unchanged transaction, no events and empty change lists. Structural refusals throw `EmulateError`. `reset` is a forward edit: pass `seed` again to restore fixtures; omission means an empty seed. `inspect` counts state, `audit` reports findings, `trace` accepts a target such as `route/stripe/confirm` or `{ state, ctx, edit }`, and `impact` follows targets such as `input/stripe/price`. Find the five offline tool descriptors at `@mayotray/emulate/tools.json`.

`createEmulateKit({ wasm })` exposes the sparse row codec. For journaled writes, use `createDurableEmulate({ wasm: compileBuild(bytes), store })` with `@mayotray/host` and `store.requireBuild: true`. Create with `{ requestId: "init", names: [{ blueprint, seed }] }` or omit `names` for an empty world. Use `apply({ requestId, baseTx, edits })` for a commit receipt and `snapshot()` to read the revision. A repeated host request ID retrieves its receipt. A new request ID for an HTTP no-op instead throws `EmulateError("NoChange")` with `details.response`; it cannot produce a valid new Brain commit. Archive, resolver, `branchAt`, `slice` and detached `reexecute(slice, bounds)` use the host contract.

## Trust Boundary

The guest checks declared rules and computes deterministic responses, state and delivery intents from supplied facts. It cannot verify signatures, attest identity, guarantee delivery or make a mock token safe to use in production.

The host owns authentication, trusted context and pins, durable storage, sockets, TLS, WebCrypto HMAC/JWT signing, timeouts, retries and deduplication. Verify inbound signatures over the original bytes before attesting. Enforce an SSRF allowlist and pin DNS results before contacting a target. Resolve opaque `{ kind: "secret_ref", key, scope }` handles to vault secrets only at authorized egress. Never put live credentials, signing keys or raw sensitive payloads into fixtures, requests, history or logs. Keep Link cursors and Cuts outside revertible state, record publication Uses before release, and never dispatch speculative or replayed events.
