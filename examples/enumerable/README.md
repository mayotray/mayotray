# mayotray.enumerable · Night Shift

The input is a saved selection named `role.union`. The agent supplies a block in
[agent.mjs](./agent.mjs). The caller saves the returned intervals as a child named
`Double exposure`. This private example uses a prototype Selection adapter.

## Run the experiment

Use the [workspace toolchain](../../docs/WASM_PROVENANCE.md) from the repository root.

1. Run `pnpm install --frozen-lockfile`.
2. Run `blood pkg fetch`.
3. Run `pnpm --filter @mayotray/host build`.
4. Run `pnpm --filter @mayotray/example-enumerable build`.
5. Run `pnpm --filter @mayotray/example-enumerable test`.

## Where does the block run?

The caller imports a trusted local module. Its closures can read objects supplied by the host.
An agent can change the predicate without adding an operation to Video.
The block has the permissions of the calling process. Only run reviewed code.

```js
const { doubleExposure } = await import("./agent.mjs")
const role = store.open(parent)
const { result } = doubleExposure(role, { clips, fps })
const child = store.save("Double exposure", result, parent.name)
const json = JSON.stringify(child)
```

Night Shift derives the role from Facts and the clip bounds from Video.
[The fixture](./night-shift.json) captures those inputs from a ten-second cut at 24 fps.
The agent reads clip credits on both lanes. It expands the merged parent once, walks the credits,
groups adjacent matches, discards short runs and ranks the survivors by length.

The host runs the predicates, projections and reducers. The zero-import Blood module accepts
membership decisions, integer keys and adjacency flags. It returns positions, stable order
and chunk ends. The host applies those plans to the original objects.
The example accepts up to 4096 items per eager step. Sort keys and their span must be safe integers.

## What survives?

The result contains one half-open interval, [120, 144). It includes the document, revision,
name and parent name. The host chooses storage. The adapter checks the source revision
and resolves the addresses using application rules. A consumer can start another chain with
`store.open(JSON.parse(json))`. The agent module is unnecessary for that read.

The parent name records lineage. The host owns name uniqueness, durable writes and change notifications.
A stale revision fails the read. A fresh result requires an explicit rerun.
The snapshot format is experimental. This example ships as a private workspace package.
