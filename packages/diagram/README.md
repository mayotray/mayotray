# @mayotray/diagram

An experimental **primitive** for editing an existing diagram. The scene stores
both the graph and its measured boxes, orthogonal paths and label positions.
Adding a step does not require moving the rest of the drawing. When no local
solution fits, the edit fails instead of quietly redrawing unrelated work.

## Insert a review step

```ts
import { createDiagram } from "@mayotray/diagram";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { toSvg, toMermaid, fromMermaid, toSceneJson } from "@mayotray/diagram/codecs";

const diagram = createDiagram({ wasm: loadDiagramWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = diagram.init({ ctx }).state;
const { state } = diagram.apply({ state: empty, baseTx: "0", ctx, edits: [
  { op: "addNode", node: { nodeId: "a", label: "Draft", entityId: "doc:42" } },
  { op: "addNode", node: { nodeId: "b", label: "Publish" } },
  { op: "connect", edge: { edgeId: "send", from: "a", to: "b" } },
] });
const request = { state, baseTx: state.tx, ctx, edits: [{
  op: "splitEdge", edgeId: "send", node: { nodeId: "c", label: "Review" }, newEdgeId: "ok",
}] } as const;
const preview = diagram.preview(request);
const result = diagram.apply(request);
const svg = toSvg(result.state);
const scene = toSceneJson(result.state);
const edits = fromMermaid(toMermaid(result.state));
const restored = diagram.apply({
  state: result.state, baseTx: result.state.tx, ctx, edits: result.diff.inverse,
});
```

`preview` and `apply` return identical candidates. Compare the canonical state
or SVG bytes directly. Each `diff.nodes`, `diff.edges` and `diff.groups` entry
contains `id`, `before` and `after`, including all geometry. `null` means absent.
The inverse is a single guarded `restore` edit; submitting it alone checks the
expected rows and revalidates the whole scene. It restores the exact diagram,
not a previous history position: `tx` advances and the caller supplies the
new context. `fork` maps a valid scene to transaction zero.

## Editing and limits

- IDs are 1–64 characters from `A-Z a-z 0-9 _ . : -`. `nodeId`, `edgeId` and
  `groupId` identify diagram rows. Optional `entityId` is a source reference;
  multiple nodes or edges may refer to one entity. Labels are not keys.
- `addNode` accepts a node and optional top-left `at: { x, y }`. `updateNode`
  replaces the label and optional entity reference while retaining the anchor.
  `moveNode` takes `nodeId` and `at`. `removeNode` removes incident edges and
  membership, deleting empty groups. `connect` takes an edge; `disconnect`
  takes `edgeId`. `splitEdge` retains the old edge ID, reference and caption
  on the first leg. It inherits a shared group. `group` takes a new
  `{ groupId, label, nodeIds }`; memberships are flat and disjoint. `ungroup`
  takes `groupId`. One batch is atomic.
- Starting from empty without explicit coordinates uses left-to-right layers.
  `relayout` requests fresh placement of the entire batch, overriding pins.
  Otherwise prior coordinates and unrelated routes remain fixed. Search uses
  bounded local offsets, ports and detours. On `NoRoute` the engine retries
  once from clean pending routes with extra lanes and a larger budget. Only
  fresh layouts and explicit `relayout` may spread the boxes farther apart.
  `DiagramError` reports e.g. `Collision`, `NoSpace` or `NoRoute` with
  `details.id`. Move the blocker or request `relayout` explicitly.
- Coordinates use integer pixels within ±1,000,000. Single-line labels take
  up to **128 UTF-8 bytes**, not 128 characters. Widths are deterministic:
  8 px per cell, typically one cell for Latin letters, two for wide characters
  and emoji, zero for combining marks. No system font is measured. Node and
  group labels are required; edge captions are optional. Node boxes have 16 px
  horizontal padding, a minimum width of 112 and height 56. The nominal
  208 px column gap leaves room for another node and two exits. Headers,
  captions, arrowheads and exit lanes reserve space. Interior right-angle
  crossings are permitted, not shared runs. Search is bounded to 12,000,000
  candidate work units plus 36,000,000 on retry. It does not minimize crossings
  globally or prove that a refused graph is unroutable. Limits: 128 nodes, 256 edges,
  32 groups, 16 points per route, 512 edits and the 8 MiB ABI frame cap.

## Hosting and formats

The root accepts bytes or a compiled module; only `/node` loads from disk.
Use `createDurableDiagram({ wasm, store })` with `compileBuild(bytes)` from
`@mayotray/host` and `store.requireBuild: true` for measured commits and
detached replay. `toRows`, `fromRows` and `validateDiff` support storage and
history. Changed named selectors use `mayotray.diagram.node`, `.edge` or
`.group` with the row ID as key. Every changed row is explicit, so there
are no additional recomputed dependents. The engine does not dereference
entity IDs or maintain external cursors.

Canonical JSON is the lossless, replayable snapshot. The [optional codecs](CODECS.md)
emit deterministic SVG or canonical `flowchart LR` Mermaid. Import also accepts
`graph`, other directions, common shapes, comments and optional edge labels.
Use partial mode to review ignored presentation before applying edits, or
`{ mode: "strict" }` to refuse lossy input:

```ts
const { edits: imported, losses } = fromMermaid(`graph TD
  A([Début]) --> B{Ready?}
  B -->|Yes| C[Publish]
  style C fill:green`, { mode: "partial" });
const candidate = diagram.preview({ state: empty, baseTx: empty.tx, ctx, edits: imported });
```

Apply imported edits to an empty state. Geometry and history are not exchanged.
`fromMermaid(text)` still returns the edit array directly, without losses.
`@mayotray/diagram/tools.json` describes inspect, audit, trace, impact and
preview. The offline CLI also supports log, diff, replay, verify and lineage.

```sh
mayotray inspect scene.json --json
mayotray trace scene.json --target node/c --json
```

Blood 0.0.26 source installation (use a revision containing this package;
the versioned command is for a matching release):

```sh
blood pkg add --path blood/mayotray_diagram --name mayotray.diagram github:mayotray/mayotray@v0.1.0
```

## Trust Boundary

Validate external snapshots with `diagram.validate({ state })` before rendering.
The engine checks referential integrity, bounds and measured geometry; it does
not verify source entities or guarantee identical font rasterization. The host
owns trusted Wasm and history pins, authorization, persistence, transport and
publication policy. Keep generated media out of the journal.
