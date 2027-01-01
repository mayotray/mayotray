# `mayotray.graph` v1

A typed directed multigraph for dependency and impact analysis. An edge points from an input to its dependent when used as a dependency graph. For example, `fetch → parse → publish` means that `blastRadius(["fetch"])` finds `parse` and `publish`, and `upstreamLineage(["publish"])` traces back to `fetch`. Other domains can give the direction their own meaning. Parallel edges, disconnected nodes, and self-loops are supported unless a constraint disallows them.

Both Blood packages are capability-free. No host, storage engine, or search service is required to run a graph query. The graph emits snapshots, typed record deltas, and selectors; the host owns durability and indexing.

## State and edits

- `init {ctx}` returns `{state}` at transaction `"0"`. `validate {state}` checks the snapshot and returns `{tx}`; `fork {state}` returns a validated copy at transaction `"0"`. For writes, `apply {state,baseTx,ctx,edits}` and `transition {state,baseTx,ctx,target}` return `{state,diff}` at `baseTx + 1`. The latter validates and restores the target graph content under the new revision and context. Requests include `v: 1`; transaction IDs and context clock/seed are canonical decimal strings. The v1 context uses `timeZone: "UTC"` and `tzVersion` of `2026e` or `2026f`.
- Snapshots use `engine: "mayotray.graph/1"` and `schema: 1`. They contain only `constraints`, `ctx`, `edges`, `engine`, `nodes`, `schema`, and `tx`, not derived indexes or paths. Node and edge arrays are ordered by ID and constraints by edge kind. All lexical comparisons use UTF-8 byte order.
- A node is `{id,kind,properties}` and an edge is `{id,from,to,kind,weight,properties}`. Node and edge IDs are unique within their own collections. A property is `{key,value}`, where `value` is `{kind:"text",value:string}`, `{kind:"int",value:safeInteger}`, `{kind:"bool",value:boolean}`, or `{kind:"null"}`. Properties are sorted by unique key. Omitted properties default to `[]`; omitted or `null` weight means `1` in a query, while `0` is a real zero-cost edge.
- `addNode` / `updateNode` take `{node}`; `addEdge` / `updateEdge` take `{edge}`. An update replaces the whole record and must retain the ID. `deleteEdge {id}` removes an edge. `deleteNode {id}` refuses if any edges are attached unless `cascade: true`, which removes exactly the incident edges, not any neighboring nodes.
- `setConstraint {constraint:{kind,sourceKinds?,targetKinds?,acyclic?}}` adds or replaces the rule for one edge kind; `deleteConstraint {kind}` removes it. Empty allowlists are unrestricted. Acyclic rules check only edges of their own kind. Edits are atomic; endpoint existence and delete refusal apply in edit order, and kind/cycle constraints are checked on the final staged graph so valid rewires need not satisfy a constraint midway through a batch.
- The diff contains `baseTx`, `tx`, `v`, and `nodes`, `edges`, `constraints` with `{id,before,after}` entries (with `null` on the missing side). `changedInputs` contains exact added, removed or modified record selectors. `recomputedDependents` contains node selectors for the affected endpoints and downstream nodes, taking the union of reachability in the prior and new snapshots and excluding nodes already in `changedInputs`. Selectors have the form `{element:{named:{namespace:"mayotray.graph.node",key:id}}}` (and analogous `.edge` and `.constraint` namespaces), consumable by Link and search without knowledge of graph rows. A constraint change affects write admission, not graph reachability. Consumers with smaller event budgets can full-resync from the canonical snapshot.

## Queries

Every query takes `state`. Omitted or `null` `edgeKinds` selects all edges; an empty list selects none. An unknown kind selects no edges of that kind. A path is `{nodes,edges}` and a visit is `{nodeId,distance,path}` with distance in hops.

| Operation | Arguments and result |
| --- | --- |
| `bfs`, `dfs`, `kHopNeighborhood` | `{nodeId,maxDepth,direction,edgeKinds?}`, with `"downstream"`, `"upstream"`, or `"both"`. Each returns visits starting at the seed. BFS and k-hop choose minimum-hop paths; DFS returns first-discovery preorder, pruning at the given tree depth. |
| `topologicalSort` | `{edgeKinds?}` → node IDs, choosing the least available ID at each step, or `CycleDetected`. |
| `stronglyConnectedComponents` | `{edgeKinds?}` → sorted node IDs per component, components ordered by their first ID, including singletons. |
| `shortestPath` | `{from,to,edgeKinds?}` → `{cost,path}` or `null`. Equal costs choose the lexically first simple path by `(next node ID, edge ID)` pairs; zero-cost cycles never repeat nodes. |
| `blastRadius` | `{nodeIds,edgeKinds?,maxDepth?}` → downstream visits with minimum hop distance to any seed. |
| `upstreamLineage` | `{nodeIds,edgeKinds?,maxDepth?}` → `{ancestors,roots}` with paths starting at a seed and following incoming edges. Roots have no incoming selected edge anywhere in the graph; a depth boundary does not make a root, and a cycle without a source root contributes no root. Use SCCs to inspect feedback groups. |

Multi-source traversals sort and deduplicate seeds and omit them from impact and ancestor sets; a seed can itself be a root. Every neighbor list is ordered by next node ID, then edge ID. The implementation uses Blood `pkg/graph` for cycle detection, Tarjan SCC, and Dijkstra distances. It uses deterministic Kahn scheduling and reconstructs weighted paths by traversing only distance-preserving edges.

Limits include 1,024 nodes, 4,096 edges and edits, 64 constraints and filter/allowlist entries, 32 properties per record, 256 UTF-8 bytes per node or edge ID, 96 bytes per kind or property key, 4,096 bytes per text value, depth 1,024, and weight `0`–`2,147,483,647`. The snapshot cap is 2 MiB and the ABI frame cap is 8 MiB. Traversal replies share a 24,000-item budget across path node/edge IDs, including roots repeated in lineage results.

Exceeding a cap refuses atomically with `LimitExceeded`, not a truncated result. The wire `details` for `identifierBytes`, `maxDepth`, `pathItems` and `replyBytes` give `{reason,observed,limit}`. For paths, `observed` counts through the first visit that would exceed the budget. Other errors include `UnknownNode`, `DuplicateNode`, `UnknownEdge`, `DuplicateEdge`, `ConstraintViolation`, `CycleDetected`, `NegativeWeight`, and stale revision `Conflict`.

## Build and verify

From the repository root:

```sh
blood pkg fetch && blood check && blood lint && blood test
pnpm --filter @mayotray/graph... build
pnpm exec vitest run packages/conformance/test/graph.test.ts
```

The SDK build uses pinned Blood 0.0.29 and emits `graph.wasm` (`wasm32-unknown-unknown`, `--release --opt z`) with zero imports and exactly six exports, including `mayotray_run`. The conformance test builds a native oracle in an isolated workspace and compares it with the packaged Wasm. Only the native oracle needs stdio.
