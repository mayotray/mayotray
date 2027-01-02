# @mayotray/graph

Use this kit when you can name the links between an input and the things that depend on it, and you need to answer “what should I check next?” with a path you can inspect. It runs the `mayotray.graph/1` directed property multigraph in a zero-import Wasm guest. It accepts parallel edges, self-loops, and disconnected nodes. The guest does not discover dependencies for you.

For impact work, our convention is **input → dependent**: if a board memo quotes a cashflow report, point the edge from the report to the memo. Start with `blastRadius` for a changed input or `upstreamLineage` for an output you need to explain. Use `shortestPath` only when edge weights answer a question you actually care about; the lightest path need not have the fewest hops. This is a recommendation, not permission to install anything, access business data, or rerun an affected process. If you already have a graph, try the worked cases against it before adding another engine.

**Role:** Graph is a primitive (`kind: "primitive"` in the MIT npm package manifest) for directed dependency and property-graph queries. Its browser-clean root accepts Wasm bytes or a compiled module; `/node` reads the installed asset.

## Install

```sh
pnpm add @mayotray/graph
# or
npm install @mayotray/graph
```

## First checkable answer

With the reviewed `@mayotray/graph` package (or its packed tarball) installed, paste this into a Node or Bun ESM file. No datastore or network is needed. This is also the **multi-hop blast radius** case: the audit log merely observes the bank event and must not be part of the `depends` result.

```js
import assert from "node:assert/strict";
import { createGraph } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";

const graph = createGraph({ wasm: loadGraphWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const node = (id) => ({ op: "addNode", node: { id, kind: "asset" } });
const edge = (id, from, to, weight = null, kind = "depends") =>
  ({ op: "addEdge", edge: { id, from, to, kind, weight } });
const build = (edits) => graph.apply({ ...graph.init({ ctx }), baseTx: "0", ctx, edits }).state;

const state = build([
  ...["bank", "cashflow", "board", "memo", "audit"].map(node),
  edge("posted", "bank", "cashflow"),
  edge("summarized", "cashflow", "board"),
  edge("quoted", "board", "memo"),
  edge("logged", "bank", "audit", null, "observes"),
]);
const visits = graph.blastRadius({ state, nodeIds: ["bank"], edgeKinds: ["depends"] });
assert.deepEqual(visits.map(({ nodeId, distance }) => [nodeId, distance]), [
  ["cashflow", 1], ["board", 2], ["memo", 3],
]);
assert.deepEqual(visits[2].path, {
  nodes: ["bank", "cashflow", "board", "memo"],
  edges: ["posted", "summarized", "quoted"],
});
assert.deepEqual(graph.upstreamLineage({ state, nodeIds: ["memo"], maxDepth: 2 }).roots, []);
```

The two-hop reverse search stops at `cashflow`, but that boundary does not make it a root. Without a depth bound the lineage includes a root at `bank`, with the path in reverse traversal order. Affected means reachable on the selected graph, not “the output was actually used” or “the output is wrong.”

For browser or edge code, use the same root entrypoint with an `ArrayBuffer`, a byte view, or a compiled `WebAssembly.Module`. Serve the package asset at an approved URL that your bundler or host resolves. The root entrypoint does not import `node:fs`.

```js
import { createGraph, graphWasmUrl } from "@mayotray/graph";

const response = await fetch(graphWasmUrl);
if (!response.ok) throw new Error(`Could not load graph Wasm: ${response.status}`);
const graph = createGraph({ wasm: await response.arrayBuffer() });
```

The raw binary also has the public package export `@mayotray/graph/wasm/graph.wasm`.

## Worked edge case: a zero-weight cycle

Append this to the first example. Here `a` and `b` can loop for zero cost, there are two parallel edges from `a` to `b`, and the two ways out cost the same. The result is a **simple** path: equal costs break ties by the lexical sequence of `(next node ID, edge ID)` pairs, not by fewest hops or insertion order. That picks `b` before `out` and `ab-1` before `ab-2`, then avoids the return to `a`.

```js
const cycle = build([
  ...["source", "out", "b", "a"].map(node),
  edge("sa", "source", "a", 0),
  edge("ab-2", "a", "b", 0),
  edge("ab-1", "a", "b", 0),
  edge("ba", "b", "a", 0),
  edge("ao", "a", "out", 1),
  edge("bo", "b", "out", 1),
]);
assert.deepEqual(graph.shortestPath({ state: cycle, from: "source", to: "out" }), {
  cost: 1,
  path: { nodes: ["source", "a", "b", "out"], edges: ["sa", "ab-1", "bo"] },
});
assert.deepEqual(graph.stronglyConnectedComponents({ state: cycle }), [["a", "b"], ["out"], ["source"]]);
assert.throws(() => graph.topologicalSort({ state: cycle }), { code: "CycleDetected" });
```

If those edges should form a DAG, put `{ op: "setConstraint", constraint: { kind: "depends", acyclic: true } }` in the edit batch. The guest checks kind and cycle constraints on the final staged graph and refuses a violating batch atomically. `deleteNode` with attached edges similarly refuses unless you explicitly pass `cascade: true` to remove those edges.

## Revisions and queries

- `init({ ctx })` returns `{ state }`; `validate({ state })` returns `{ tx }`; `fork({ state })` copies content at revision `"0"`.
- `apply({ state, baseTx, ctx, edits })` and `transition({ state, baseTx, ctx, target })` return `{ state, diff }` at the next revision. Edits can add, replace, or delete nodes and edges and set or delete edge-kind constraints. Make `baseTx` the revision of `state`. Keep `tx`, `ctx.clockMs`, and `ctx.seed` as canonical decimal strings. v1 requires `UTC` and tz version `2026e` or `2026f`.
- `bfs`, `dfs`, and `kHopNeighborhood` take `{ state, nodeId, maxDepth, direction, edgeKinds? }` and return visits from the seed. A visit's `distance` is in hops. BFS and k-hop give shortest hop distances; DFS returns first-discovery preorder, which can differ from BFS.
- `topologicalSort({ state, edgeKinds? })` returns node IDs or refuses a cycle. `stronglyConnectedComponents({ state, edgeKinds? })` includes singleton components. `shortestPath({ state, from, to, edgeKinds? })` returns `{ cost, path }` or `null` if unreachable.
- `blastRadius` and `upstreamLineage` take `{ state, nodeIds, edgeKinds?, maxDepth? }`. Repeated seeds are deduplicated and the seeds are omitted from affected and ancestor results. A seed may still be a root. In every query, omitted or `null` `edgeKinds` selects all edge kinds; `[]` selects none. IDs and ties use UTF-8 byte order.
- A node or edge property has a `key` and a tagged value (`text`, `int`, `bool`, or `null`). `int` means a JavaScript safe integer, not arbitrary i64 or a float. A weight is an integer from `0` to `2_147_483_647`; an omitted or `null` weight costs one, while zero stays zero.
- Diffs retain before/after records for nodes, edges, and constraints, plus Link-compatible selectors in `changedInputs` and `recomputedDependents` (for example, `{ element: { named: { namespace: "mayotray.graph.node", key: "memo" } } }`). The latter conservatively includes downstream nodes affected in the before or after graph. It does not certify any external effect.

## Graph interchange: DOT and JGF

`@mayotray/graph/dot` and `@mayotray/graph/jgf` are text codecs with no runtime
dependencies, Wasm, or I/O. Pass a snapshot or its `{ nodes, edges }` to
`exportDot` or `exportJgf`. `importDot` and `importJgf` take text and return
`{ directed, nodes, edges }`. These are graph records, not a revision: graph
constraints, revision IDs, context, and history do not cross either format.

```js
import { exportDot, importDot } from "@mayotray/graph/dot";
import { exportJgf, importJgf } from "@mayotray/graph/jgf";

const dot = exportDot(state); // A directed graph from the Wasm snapshot.
const jgf = exportJgf(importDot(dot));
const { directed, nodes, edges } = importJgf(jgf);
if (!directed) throw new Error("The Wasm graph requires directed edges");

const fresh = graph.init({ ctx }).state;
const { state: restored } = graph.apply({
  state: fresh, baseTx: fresh.tx, ctx,
  edits: [
    ...nodes.map(node => ({ op: "addNode", node })),
    ...edges.map(edge => ({ op: "addEdge", edge })),
  ],
});
```

For more than 4,096 edits, apply smaller batches with nodes before edges.
Import is a structural check; Wasm still validates its snapshot and any
constraints you set. Both codecs keep parallel edges, loops, isolated nodes,
text, booleans, nulls, safe integer properties, and exact integer weights.
Records are returned and written in UTF-8 ID order. Missing edge IDs are
assigned `edge:1`, `edge:2`, and so on in input order, skipping explicit IDs.
Undirected documents can be converted between formats without inventing a
direction; they are not directly loadable into the directed Wasm graph.

- **DOT:** Supports a single flat `digraph` (`->`) or `graph` (`--`), optional
  name, implicit nodes, edge chains, node and edge defaults, and `//`, `/* … */`
  and `#` comments. Ordinary attributes import as text properties; `kind`,
  edge `id`, and edge `weight` are structural. Graph attributes are ignored.
  A visible node or edge `label` decodes `\n`, `\l`, and `\r` to plain-text
  line breaks (alignment is not retained), and `\\` to a literal backslash.
  Context-dependent escapes such as `\N` are refused; unknown escapes keep
  the following character without the backslash. These rules are specific
  to the visible `label` attribute.
  Exports use quoted IDs, visible text `label`s, and a `mayotray_properties`
  attribute for the exact typed values. An exact label in that payload takes
  precedence on import. Arbitrary property names are not
  emitted as active renderer attributes. Backslashes in structural IDs and
  kinds use reversible aliases with `mayotray_id` / `mayotray_kind`, rather
  than depending on renderer-specific backslash interpretation. Subgraphs,
  ports, HTML strings, and repeated strict edges are refused.
- **JGF v2:** Supports a single `graph` with a node map and edge array. The
  edge `source`, `target`, `id`, and `relation` are structural; `metadata.kind`
  is the node kind and `metadata.weight` is the edge weight. A text `label`
  is promoted to the standard label field. Other properties go in
  `metadata.properties`; flat scalar node or edge metadata is also accepted
  on import. Graph-level `id`, `label`, `type`, and `metadata` are not retained.
  Collections, hyperedges, mixed directions, and non-scalar node or edge
  properties are refused. Numbers must be canonical safe decimal integers
  (no fractions or exponents).

Both subpaths export the same `GraphInterchangeError`, with code
`InvalidSyntax`, `InvalidGraph`, `UnsupportedFeature`, or `LimitExceeded`.
Syntax errors include a zero-based UTF-16 offset. Limits include 8 MiB
UTF-8 text, 2 MiB of graph records, 1,024 nodes, 4,096 edges, 32 properties
per record, and 4,096 UTF-8 bytes per text property. Parsers also cap JSON
depth and value count and DOT token count and quoted string length. Treat all
imported content as data; the codecs do not execute attributes or render files.
After a workspace build, verify the packed subpaths from the repository root
with Node 24 and Bun 1.4: `node --experimental-vm-modules packages/graph/scripts/verify-packed.mjs`.

## Durable Brain history

Use `createDurableGraph({ wasm, store })` to commit sparse rows with a Brain port and public `@mayotray/host` storage adapter. Supply `store: { doc, actor, brain, storage, authorize, sampleContext, build? }`. `brain` is a `BrainPort` (for example, `createWasmBrainPort` over your reviewed Brain-capable Wasm), and `storage` is a `StorageAdapter`. `MemoryStorage` is useful for local checks; use a durable adapter for durability across process loss. The host owns authorization, persistence, and receipt replay; none of them run in the graph guest.

```js
import { createDurableGraph } from "@mayotray/graph";

export async function recordDependency(wasm, store) {
  const graph = createDurableGraph({ wasm, store });
  await graph.create({ requestId: "graph-create" });
  await graph.apply({
    requestId: "record-dependency", baseTx: "0",
    edits: [
      { op: "addNode", node: { id: "report", kind: "input" } },
      { op: "addNode", node: { id: "memo", kind: "output" } },
      { op: "addEdge", edge: { id: "quote", kind: "depends", from: "report", to: "memo" } },
    ],
  });
  return graph.blastRadius({ nodeIds: ["report"], at: "1" });
}
```

The same request ID and intent returns the stored receipt after an ambiguous write; the same ID with different intent is refused. Durable queries can pin `at` to a prior revision. `changesSince({ tx })` returns typed diffs for available revisions, and `revertTo` restores old content as a new revision rather than rewriting history.

For strict history, set `store.requireBuild: true` and pass `wasm: compileBuild(bytes)` from `@mayotray/host` to `createDurableGraph`. The wrapper forwards `store.archive` and `store.resolveKit`. Use `graph.reexecute(slice, { start, end })` with trusted commit pins for replay without live writes.

## Tool descriptors

`@mayotray/graph/tools.json` is plain data: load and validate its standalone JSON
Schemas without the SDK runtime, WebAssembly, or any transport dependency. To
execute a descriptor, use the supplied snapshot or resolve the document,
revision/Cut/Tag and proof reference through your host's history policy first.
Include the resolved revision when available; a detached preview is not a commit.

Use `GraphKit.validate` for structural counts and the invariant audit.
`upstreamLineage` supplies `trace` (page ancestors and roots separately);
`blastRadius` supplies `impact`; `shortestPath` supplies a cost and path hops.
`preview` calls `apply` with the resolved state's `tx` as `baseTx`, then audits
the returned state. It returns the unchanged native `diff` and paged `audit`,
or the typed refusal when no candidate exists.

## Install the Blood library

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_graph --name mayotray.graph github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

The engine checks graph constraints and answers queries over supplied vertices and edges. It cannot discover missing dependencies or decide what response to take. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to Do What?

- **Graph behavior.** The SDK tests run the packaged guest and assert the exact paths above, cycle refusal, filtering, and lossless numeric boundaries. The underlying engine's host tests also compare native and Wasm replies with independent graph oracles. This verifies graph results from supplied inputs, not whether the supplied dependencies describe reality.
- **Revision behavior.** A Brain-backed test loses the reply after commit, reopens stored bytes, obtains the identical receipt, checks historical paths and exact typed deltas, and restores forward. That does not prove who supplied a dependency, that a report was released, or that the repository observes every external use of the graph. Record a build, revision, and use evidence alongside any real decision.
- **Artifact and access.** From the monorepo root, `pnpm --filter @mayotray/graph... build` builds the SDK and its guest using the shared Wasm build path. The build uses Blood `0.0.30` and checks its release `--opt z` guest for zero imports and the six expected exports, including `mayotray_run`. This is not an audit of JavaScript, storage, deployment, or provenance of an arbitrary supplied binary. Pin the build and compare its digest against evidence you trust before using it with business data. If the build, intended access, or policy changes, recheck the affected claim.
- **Limits.** v1 allows 1,024 nodes and depth, 4,096 edges, 256 UTF-8 bytes per node or edge ID, 96 bytes per kind or property key, and a 2 MiB snapshot. A traversal may emit at most 24,000 node and edge IDs across all paths, including repeated roots. `GraphError` with code `LimitExceeded` reports `details.reason`, `observed` and `limit` for `identifierBytes`, `maxDepth`, `pathItems` and `replyBytes`. For example, `{ reason: "pathItems", observed: 24024, limit: 24000 }` means the next complete path would cross the budget. Reduce `maxDepth` or narrow `edgeKinds`; no partial visits were returned.
