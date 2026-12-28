# One checkout, three offline transports

Run from the repository root after `pnpm install --frozen-lockfile` and `pnpm build`:

```sh
node examples/emulate-live-swap/dist/cli.js --out /tmp/stripe-checkout
pnpm examples:verify-parity
```

The CLI prints a JSON report and writes `stripe-slice.json` (executable Brain
history and pins) and `stripe-cassette.json` (redacted HTTP observations).
The parity command compares the report and both files byte for byte across
Node and Bun in different time zones. No API key, server or network is needed.

## What changes at the transport boundary?

[`checkout`](src/transport.ts) creates, confirms and refunds one Stripe-like
payment intent. It accepts a single `Transport.dispatch(call)` interface.

- **Emulate:** the [runner](src/run.ts) uses `stripeBlueprint`, its mock
  token and `mayotray.emulate`. It checks each response and outbox event
  against the committed snapshot and reads the corresponding journal diff.
- **Simulated live:** the host permits the exact HTTPS origin, service,
  operation, method, path, payload shape and `secret_ref` grant before
  resolving the credential into the `Authorization` header. Redirects are
  disabled. The only `fetch` is an [injected fixture](src/provider.ts) using
  `Request` and `Response` in memory. It deliberately echoes a canary in a
  cookie and debug field. Only status and the allowed event fields survive.
- **Replay:** a SHA-256 fingerprint covers the canonical call (including
  the opaque credential handle), origin and pinned engine/seed contract.
  A changed cassette digest, missing key or ambiguous match fails closed.
  Replay has no fetch or vault dependency.

## One event stream, three responsibilities

The runner compares status classes and exact tagged event values before
using the same pinned emulator changes for [Link settlement](src/links.ts)
in three **isolated** sets of target journals. This compares outcomes; it
does not post the same payment three times to one journal.

| Source | Target | Evidence |
| --- | --- | --- |
| `invoice.paid` and `stripe.invoices/inv1#amount` | `mayotray.ledger` | Debit cash and credit sales for `9007199254740993` USD minor units, beyond JavaScript’s safe integer range. |
| `invoice.paid` | `mayotray.pipeline` | A trigger → sink DAG automatically captures the tagged receipt under the event ID. |
| `charge.refunded` | `mayotray.ledger` | Append a reversal referencing the original posting. Sales return to zero. |
| `charge.refunded` | `mayotray.workflow` | Open a review and stage reconciliation. A separate finance vote moves the FSM from pending review to reconciled. This reviews an observed refund; it does not authorize the original payment. |

Link records source and target revisions, request IDs and mapping version.
Unrelated changes advance only observation cursors. A second plan must be
empty and the cut must settle before the host publishes the result through
`UseLog`. A fresh host re-executes the pinned slice using the Brain port
from `@mayotray/brain`. Detached branches simulate a different amount and
bind the structured `#DIV/0!` error to `price`: `/v1/quote` must refuse with
422, no event, no state change and no new diff. Neither branch writes live storage.

## Trust boundary

This is a composed example, not a Stripe client or a complete SCB proxy.
The artifact contains a **mock** bearer label, never the simulated live
credential. The host owns credential grants, rotation, DNS and TLS policy,
webhook authentication, durable storage and trusted pins. Treat the cassette
digest and slice bounds as independently trusted inputs in production;
bundling them here makes the demonstration reproducible, not authenticated.
No webhook is sent. The example does not guarantee cross-store atomicity.
