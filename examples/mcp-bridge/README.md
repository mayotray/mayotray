# Offline mayotray MCP host pattern

This private example wires public SDKs and their JSON Schema catalogs to a host. It does not start a server, use an MCP client, call a model, or read from the network.

```sh
pnpm build
node examples/mcp-bridge/dist/cli.js --out ./out
pnpm examples:verify-parity
```

The example uses four host surfaces:

1. **Code Mode:** `search(query)` indexes Calendar, Host and ICS descriptors. `execute(program)` accepts a small JSON instruction list of capability names. It resolves and authorizes the entire list before running anything. It is not JavaScript evaluation: the instruction language has no ambient I/O, imports, loops, arbitrary arguments or write access. Discovering a tool does not grant authority to call it.
2. **Coarse deliverable:** `publishSchedule` verifies a pinned schedule, appends a Host Use record, and returns a bounded, content-addressed artifact handle. Native snapshots and proof slices stay behind in-memory handles.
3. **Deterministic passthrough:** Audit wraps Calendar validation and conflict evidence; verify re-executes a detached Host slice against retained commit and measured build pins. The adapters validate both sides against their public manifests. Neither mutates the schedule.
4. **Atomic batch:** The host previews all edits against one revision, audits the complete candidate, and stages the external export before committing with the original base transaction. One overlapping edit rejects the entire batch. After a successful compare-and-swap the response returns an ICS handle and `losses[]`: the recurrence rule was materialized into individual instances in the requested window.

Only the CLI writes the artifact to disk. The in-memory artifact map is not a durable publication service; production callers would also need to authenticate handle access, persist independently trusted pins, and coordinate commit and external delivery through a durable outbox.
