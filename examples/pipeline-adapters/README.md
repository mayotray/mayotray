# One order, three durable hosts

This offline example imports [an n8n workflow](src/order.n8n.json) in strict mode.
A manual trigger supplies order `42`, Set adds `tier: paid`, Wait pauses for
one second and HTTP Request asks to queue the order. The URL is data, not a
network destination. The examples use simulated host APIs, not vendor SDKs.

From the repository root, after `pnpm install --frozen-lockfile` and `pnpm build`:

```sh
node examples/pipeline-adapters/dist/cli.js --out /tmp/orders
pnpm examples:verify-parity
```

The CLI prints the preview, trace, host evidence and final commit pin. It writes
`order-slice.json` with the same executable Brain slice and bounds for all
three hosts. The parity check compares both outputs byte for byte under Node
and Bun in different time zones.

[The runner](src/run.ts) commits only the imported definition before auditing
and previewing a trigger with mock timer and action results. It checks that
preview leaves the store unchanged. Each host then starts from the same saved
bytes. The runner reads commands **only from committed run state**, checks them
against the preview, and commits each result as an `advance` edit.

| [Adapter](src/adapters.ts) | What survives a restart | What the example checks |
| --- | --- | --- |
| Cloudflare Workflows | Named `step.do` results and `step.sleepUntil` deadlines | Reopen Brain after dispatch but before `advance`. Redelivery uses the same step key and doesn't submit a second request. |
| Temporal | Ordered timer and Activity completions | Evict the worker and rerun from the beginning with a copy of that history. Any changed command or attempt to schedule a new effect fails. |
| Pi Durable | Pending commands as the task outbox, plus dispatcher receipts | A private `onYield` gate rejects a structured `#DIV/0!` before dispatch. Redelivery of approved tasks reuses the recorded receipt. |

The Pi refusal uses a deliberately altered copy of the previewed action to
exercise host policy independently: the engine would already block downstream
actions on a structured error. Ordinary text containing `#DIV/0!` is not an error.

**Trust boundary.** The standalone `@mayotray/brain` guest checks history. A fresh host re-executes the pinned slice without touching
the dispatchers. The in-memory storage and receipt maps simulate persistence,
not atomicity with an external service. A production host must persist receipts,
authorize destinations, protect credentials and pins, and pass the idempotency
key to a receiver that can deduplicate retries after an uncertain delivery.
