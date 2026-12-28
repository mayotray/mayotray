import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  canonical, createDurableHost, createWasmBrainPort, HostError, loadEngine, MemoryStorage, parseCanonical, run,
} from "@mayotray/host";
import type { Ctx, EngineReply, JournalDiff, Kit, Proposal, Row, WasmEngine } from "@mayotray/host";
import { buildNativeOracle } from "./native-oracle.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const engineId = "mayotray.graph/1";
const info = {
  abi: 1, kit: "mayotray.graph", schema: 1, hooks: [],
  capabilities: [
    "apply", "bfs", "blastRadius", "dfs", "fork", "init", "kHopNeighborhood", "shortestPath",
    "stronglyConnectedComponents", "topologicalSort", "transition", "upstreamLineage", "validate",
  ],
};

type Property = { key: string; value: { kind: "text"; value: string } | { kind: "int"; value: number } |
  { kind: "bool"; value: boolean } | { kind: "null" } };
type Node = { id: string; kind: string; properties: Property[] };
type Edge = { id: string; from: string; to: string; kind: string; weight: number | null; properties: Property[] };
type State = { ctx: Ctx; engine: typeof engineId; schema: 1; tx: string; nodes: Node[]; edges: Edge[]; constraints: unknown[] };
type Edit = { op: "addNode"; node: Node } | { op: "addEdge"; edge: Edge } | { op: "deleteNode"; id: string; cascade?: boolean };
type Mutation = { state: State; diff: JournalDiff };
type Direction = "downstream" | "upstream" | "both";
type Path = { nodes: string[]; edges: string[] };
type Visit = { nodeId: string; distance: number; path: Path };
type Request = { v: number; op: string; [key: string]: unknown };

const request = (op: string, fields: Record<string, unknown> = {}): Request => ({ v: 1, op, ...fields });
const ok = (value: unknown) => ({ v: 1, ok: true, value });
const lex = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const byId = (a: { id: string }, b: { id: string }) => lex(a.id, b.id);
const node = (id: string, kind = "asset"): Node => ({ id, kind, properties: [] });
const edge = (id: string, from: string, to: string, weight: Edge["weight"] = null, kind = "uses"): Edge =>
  ({ id, from, to, kind, weight, properties: [] });
const snapshot = (tx: string, nodes: Node[] = [], edges: Edge[] = []): State =>
  ({ ctx, engine: engineId, schema: 1, tx, nodes: nodes.toSorted(byId), edges: edges.toSorted(byId), constraints: [] });
const empty = snapshot("0");
const additions = (nodes: Node[], edges: Edge[]): Edit[] =>
  [...nodes.map(node => ({ op: "addNode", node }) as const), ...edges.map(edge => ({ op: "addEdge", edge }) as const)];

let cwd: string | undefined;
let nativePath: string;
const wasmBytes = readFileSync(new URL(import.meta.resolve("@mayotray/graph/wasm/graph.wasm")));
const module = new WebAssembly.Module(wasmBytes);

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-graph-"));
  cwd = dir;
  const source = readFileSync(new URL("../../../blood/mayotray_graph_wasm/peer.blood.in", import.meta.url), "utf8");
  nativePath = buildNativeOracle(dir, "graph_peer", ["abi", "graph"], source);
}, 250_000);

afterAll(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

function compare<T>(
  cases: T[], getRequest: (test: T) => Request, check: (test: T, reply: EngineReply, label: string) => void,
) {
  const requests = cases.map(test => canonical(getRequest(test)));
  const bytes = execFileSync(nativePath, {
    input: requests.join("\n") + "\n", maxBuffer: 32 * 1024 * 1024, timeout: 60_000,
  });
  const lines = decoder.decode(bytes).split("\n");
  expect(lines.pop()).toBe("");
  expect(lines).toHaveLength(cases.length);
  for (const [i, test] of cases.entries()) {
    const label = `frame ${i}: ${requests[i]}`;
    const wasm = run(module, encoder.encode(requests[i]!));
    expect(lines[i], label).toBe(decoder.decode(wasm));
    check(test, parseCanonical(lines[i]!) as EngineReply, label);
  }
}

type Check = { input: Request; expected: { value: unknown } | { code: string } };

function compareQueries(cases: Check[]) {
  compare(cases, test => test.input, ({ expected }, reply, label) => {
    if ("value" in expected) expect(reply, label).toStrictEqual(ok(expected.value));
    else expect(reply, label).toMatchObject({ v: 1, ok: false, code: expected.code });
  });
}

it("discovers the zero-import graph guest and agrees with the native info and init frames", () => {
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(Object.fromEntries(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))).toEqual({
    memory: "memory", __wasm_call_ctors: "function", __blood_last_trap_ptr: "function",
    blood_alloc: "function", blood_free: "function", mayotray_run: "function",
  });
  const engine = loadEngine(module);
  expect(engine.info).toStrictEqual(info);
  expect(engine.run(request("info"), { initialOutputCapacity: 1 })).toStrictEqual(ok(info));
  compareQueries([
    { input: request("info"), expected: { value: info } },
    { input: request("info", { v: 2 }), expected: { code: "UnsupportedVersion" } },
    { input: request("info", { extra: true }), expected: { code: "InvalidRequest" } },
    { input: request("init", { ctx }), expected: { value: { state: empty } } },
    { input: request("validate", { state: empty }), expected: { value: { tx: "0" } } },
    { input: request("stronglyConnectedComponents", { state: empty }), expected: { value: [] } },
    { input: request("topologicalSort", { state: empty }), expected: { value: [] } },
  ]);
});

type Step = { to: string; id: string; cost: number };

function steps(edges: Edge[], from: string, direction: Direction): Step[] {
  return edges.flatMap(e => {
    const to = direction !== "upstream" && e.from === from ? e.to
      : direction !== "downstream" && e.to === from ? e.from : undefined;
    return to === undefined ? [] : [{ to, id: e.id, cost: e.weight ?? 1 }];
  }).sort((a, b) => lex(a.to, b.to) || lex(a.id, b.id));
}

const seedVisit = (nodeId: string): Visit => ({ nodeId, distance: 0, path: { nodes: [nodeId], edges: [] } });
const extend = ({ distance, path }: Visit, step: Step): Visit =>
  ({ nodeId: step.to, distance: distance + 1, path: { nodes: [...path.nodes, step.to], edges: [...path.edges, step.id] } });

function bfs(edges: Edge[], seeds: string[], direction: Direction, maxDepth: number): Visit[] {
  const seen = new Set(seeds);
  let frontier = [...seen].sort(lex).map(seedVisit);
  const visits: Visit[] = [];
  for (let depth = 0; frontier.length && depth <= maxDepth; depth++) {
    visits.push(...frontier);
    if (depth === maxDepth) break;
    frontier = frontier.flatMap(parent => steps(edges, parent.nodeId, direction).flatMap(step => {
      if (seen.has(step.to)) return [];
      seen.add(step.to);
      return [extend(parent, step)];
    }));
  }
  return visits;
}

function dfs(edges: Edge[], start: string, direction: Direction, maxDepth: number): Visit[] {
  const seen = new Set<string>();
  const visits: Visit[] = [];
  function visit(at: Visit) {
    if (seen.has(at.nodeId)) return;
    seen.add(at.nodeId);
    visits.push(at);
    if (at.distance < maxDepth) {
      for (const step of steps(edges, at.nodeId, direction)) visit(extend(at, step));
    }
  }
  visit(seedVisit(start));
  return visits;
}

function shortestPath(edges: Edge[], from: string, to: string) {
  type Candidate = { cost: number; path: Path };
  const candidates: Candidate[] = [];
  function enumerate(visit: Visit, cost: number) {
    if (visit.nodeId === to) {
      candidates.push({ cost, path: visit.path });
      return;
    }
    for (const step of steps(edges, visit.nodeId, "downstream")) {
      if (!visit.path.nodes.includes(step.to)) enumerate(extend(visit, step), cost + step.cost);
    }
  }
  enumerate(seedVisit(from), 0);
  candidates.sort((a, b) => {
    if (a.cost !== b.cost) return a.cost - b.cost;
    for (let i = 0; i < Math.min(a.path.edges.length, b.path.edges.length); i++) {
      const order = lex(a.path.nodes[i + 1]!, b.path.nodes[i + 1]!) || lex(a.path.edges[i]!, b.path.edges[i]!);
      if (order) return order;
    }
    return a.path.edges.length - b.path.edges.length;
  });
  return candidates[0] ?? null;
}

function stronglyConnectedComponents(ids: string[], edges: Edge[]) {
  const index = new Map<string, number>(), low = new Map<string, number>();
  const stack: string[] = [], active = new Set<string>(), groups: string[][] = [];
  function visit(id: string) {
    index.set(id, index.size);
    low.set(id, index.get(id)!);
    stack.push(id);
    active.add(id);
    for (const { to } of steps(edges, id, "downstream")) {
      if (!index.has(to)) {
        visit(to);
        low.set(id, Math.min(low.get(id)!, low.get(to)!));
      } else if (active.has(to)) {
        low.set(id, Math.min(low.get(id)!, index.get(to)!));
      }
    }
    if (low.get(id) !== index.get(id)) return;
    const group: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      group.push(member);
    } while (member !== id);
    groups.push(group.sort(lex));
  }
  for (const id of ids) if (!index.has(id)) visit(id);
  return groups.sort((a, b) => lex(a[0]!, b[0]!));
}

function topologicalSort(ids: string[], edges: Edge[]) {
  const pending = new Set(ids.toSorted(lex));
  const ordered: string[] = [];
  while (pending.size > 0) {
    const next = [...pending].find(id => !edges.some(e => e.to === id && pending.has(e.from)));
    if (next === undefined) return { code: "CycleDetected" };
    pending.delete(next);
    ordered.push(next);
  }
  return { value: ordered };
}

function prng(seed: number) {
  let state = (seed | 0) || 1;
  return (max: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % max;
  };
}

function sample(seed: number) {
  const next = prng(seed);
  const shuffle = <T>(items: T[]) => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = next(i + 1);
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
    return items;
  };
  const ids = shuffle(["a", "aa", "b", "b10", "b2", "c", "x", "z"]).slice(0, 1 + next(8));
  const nodes = ids.map(id => node(id, next(2) ? "asset" : "job"));
  const edges: Edge[] = [];
  function connect(i: number, j: number) {
    const weights = [null, 0, 1, 2, 5, 8] as const;
    edges.push(edge(`e${edges.length}`, ids[i]!, ids[j]!, weights[next(weights.length)]!, next(2) ? "uses" : "flows"));
  }
  const pattern = seed % 7;
  for (let i = 0; i < ids.length; i++) {
    for (let j = 0; j < ids.length; j++) {
      if (i === j || pattern === 0 || (pattern === 1 && i >= j) ||
          (pattern === 2 && (i < ids.length / 2) !== (j < ids.length / 2))) continue;
      if (next(100) >= (pattern === 3 ? 66 : 28)) continue;
      connect(i, j);
      if (pattern === 4 && next(2) === 0) connect(i, j);
    }
  }
  if (pattern === 5 && ids.length > 1) {
    for (let i = 0; i < ids.length; i++) connect(i, (i + 1) % ids.length);
  }
  return { state: snapshot("1", nodes, edges), edits: additions(shuffle(nodes), shuffle(edges)), ids, seed };
}

const seeded = new Map<string, ReturnType<typeof sample>>();
for (let i = 0; seeded.size < 128; i++) {
  const graph = sample((0x2442b7d1 + Math.imul(i, 0x9e3779b9)) >>> 0);
  seeded.set(canonical(graph.state), graph);
}
const graphs = [...seeded.values()];

it.each([0, 32, 64, 96])("matches independent graph oracles on 32 seeded cases starting at %i", (offset) => {
  const cases = graphs.slice(offset, offset + 32);
  compare(cases, ({ edits }) => request("apply", { state: empty, baseTx: "0", ctx, edits }), ({ state }, reply, label) => {
    expect(reply, label).toMatchObject(ok({
      diff: { v: 1, baseTx: "0", tx: "1", changedInputs: expect.any(Array), recomputedDependents: [] },
    }));
    if (!reply.ok) throw new Error(label);
    expect((reply.value as Mutation).state, label).toStrictEqual(state);
  });

  const queries: Check[] = [];
  for (const { state, ids, seed } of cases) {
    const next = prng(seed ^ 0x302f5c31);
    const add = (op: string, fields: Record<string, unknown>, expected: Check["expected"]) =>
      queries.push({ input: request(op, { state, ...fields }), expected });
    add("validate", {}, { value: { tx: state.tx } });
    const nodeId = ids[next(ids.length)]!, to = ids[next(ids.length)]!;
    const nodeIds = [ids.at(-1)!, ids[0]!, ids.at(-1)!];
    for (const edgeKinds of [undefined, null, [], [next(2) ? "uses" : "flows"]]) {
      const filter = edgeKinds === undefined ? {} : { edgeKinds };
      const selected = state.edges.filter(e => edgeKinds == null || edgeKinds.includes(e.kind));
      for (const direction of ["downstream", "upstream", "both"] as const) {
        const maxDepth = next(ids.length + 2);
        const input = { nodeId, direction, maxDepth, ...filter };
        const expected = { value: bfs(selected, [nodeId], direction, maxDepth) };
        add("bfs", input, expected);
        add("kHopNeighborhood", input, expected);
        add("dfs", input, { value: dfs(selected, nodeId, direction, maxDepth) });
      }
      add("shortestPath", { from: nodeId, to, ...filter }, { value: shortestPath(selected, nodeId, to) });
      add("stronglyConnectedComponents", filter, { value: stronglyConnectedComponents(ids, selected) });
      add("topologicalSort", filter, topologicalSort(ids, selected));
      const maxDepth = next(ids.length + 1);
      add("blastRadius", { nodeIds, maxDepth, ...filter }, {
        value: bfs(selected, nodeIds, "downstream", maxDepth).filter(v => !nodeIds.includes(v.nodeId)),
      });
      const upstream = bfs(selected, nodeIds, "upstream", edgeKinds === undefined ? Infinity : maxDepth);
      add("upstreamLineage", { nodeIds, ...(edgeKinds === undefined ? {} : { maxDepth }), ...filter }, {
        value: {
          ancestors: upstream.filter(v => !nodeIds.includes(v.nodeId)),
          roots: upstream.filter(v => !selected.some(e => e.to === v.nodeId)),
        },
      });
    }
  }
  compareQueries(queries);
}, 120_000);

it("pins zero-weight and ordered-pair ties, preorder, and global roots at a depth boundary", () => {
  const state = snapshot("1", ["a", "b", "c", "d", "z"].map(id => node(id)), [
    edge("z-edge", "a", "b", 0),
    edge("b-edge", "a", "b", 0),
    edge("a-edge", "a", "c", 0),
    edge("b-z", "b", "z", 0),
    edge("c-z", "c", "z", 0),
    edge("d-c", "d", "c", 0),
    edge("z-b", "z", "b", 0),
  ]);
  const a = seedVisit("a");
  const b = extend(a, { id: "b-edge", to: "b", cost: 0 });
  const c = extend(a, { id: "a-edge", to: "c", cost: 0 });
  const z = extend(b, { id: "b-z", to: "z", cost: 0 });
  const traversal = { state, nodeId: "a", maxDepth: 2, direction: "downstream" };
  compareQueries([
    { input: request("shortestPath", { state, from: "a", to: "z" }), expected: { value: { cost: 0, path: z.path } } },
    { input: request("shortestPath", { state, from: "a", to: "a" }), expected: { value: { cost: 0, path: a.path } } },
    { input: request("shortestPath", { state, from: "z", to: "a" }), expected: { value: null } },
    { input: request("dfs", traversal), expected: { value: [a, b, z, c] } },
    { input: request("bfs", traversal), expected: { value: [a, b, c, z] } },
    { input: request("blastRadius", { state, nodeIds: ["d", "a", "d"] }), expected: { value: [b, c, z] } },
    {
      input: request("upstreamLineage", { state, nodeIds: ["z", "a"], maxDepth: 0 }),
      expected: { value: { ancestors: [], roots: [a] } },
    },
  ]);
});

it("normalizes typed edits, enforces kind constraints, and orders IDs by UTF-8 bytes", () => {
  const text: Property = { key: "title", value: { kind: "text", value: "Tier 3\t\u001b🚀" } };
  const number: Property = { key: "score", value: { kind: "int", value: -1 } };
  const bmp = { ...node("\uE000"), properties: [text, number] };
  const ast = node("🚀", "job");
  const constraint = { kind: "uses", sourceKinds: ["job", "asset"], targetKinds: ["job"], acyclic: true };
  const state = {
    ...snapshot("1", [ast, { ...bmp, properties: [number, text] }], [edge("to-job", bmp.id, ast.id)]),
    constraints: [{ ...constraint, sourceKinds: ["asset", "job"] }],
  };
  compare([{ state }], () => request("apply", {
    state: empty, baseTx: "0", ctx, edits: [
      { op: "setConstraint", constraint },
      { op: "addNode", node: ast },
      { op: "addNode", node: bmp },
      { op: "addEdge", edge: { id: "to-job", from: bmp.id, to: ast.id, kind: "uses" } },
    ],
  }), ({ state }, reply, label) => {
    expect(reply, label).toMatchObject(ok({ state, diff: {
      constraints: [{ id: "uses", before: null, after: state.constraints[0] }],
    } }));
  });
  compareQueries([
    { input: request("topologicalSort", { state, edgeKinds: [] }), expected: { value: [bmp.id, ast.id] } },
    { input: request("shortestPath", { state, from: bmp.id, to: ast.id }),
      expected: { value: { cost: 1, path: { nodes: [bmp.id, ast.id], edges: ["to-job"] } } } },
    { input: request("apply", { state, ctx, baseTx: "1", edits: [{ op: "deleteNode", id: ast.id }] }),
      expected: { code: "ConstraintViolation" } },
    { input: request("apply", { state, ctx, baseTx: "1", edits: [{ op: "addEdge", edge: edge("wrong", ast.id, bmp.id) }] }),
      expected: { code: "ConstraintViolation" } },
    { input: request("apply", { state, ctx, baseTx: "1", edits: [{ op: "addEdge", edge: edge("negative", bmp.id, ast.id, -1) }] }),
      expected: { code: "NegativeWeight" } },
    { input: request("blastRadius", { state, nodeIds: [bmp.id, "missing"] }), expected: { code: "UnknownNode" } },
  ]);
});

function call<T>(engine: WasmEngine, op: string, fields: Record<string, unknown> = {}): T {
  const reply = engine.run(request(op, fields));
  if (!reply.ok) throw new HostError(reply.code, reply.details);
  return reply.value as T;
}

function graphKit(engine: WasmEngine): Kit<State, Edit, JournalDiff> {
  const row = (relation: string, key: string, body: unknown): Row => ({ relation, key: canonical(key), body: canonical(body) });
  return {
    init: ({ ctx }) => call(engine, "init", { ctx }),
    apply: fields => call(engine, "apply", fields),
    transition: fields => call(engine, "transition", fields),
    validate: fields => call(engine, "validate", fields),
    fork: fields => call(engine, "fork", fields),
    toRows({ nodes, edges, ...meta }) {
      return [row("meta", "", meta), ...nodes.map(n => row("node", n.id, n)), ...edges.map(e => row("edge", e.id, e))];
    },
    fromRows(rows) {
      const meta = parseCanonical(rows.find(r => r.relation === "meta")!.body) as Omit<State, "nodes" | "edges">;
      const items = <T>(relation: string) => rows.filter(r => r.relation === relation).map(r => parseCanonical(r.body) as T);
      return { ...meta, nodes: items<Node>("node").sort(byId), edges: items<Edge>("edge").sort(byId) };
    },
  };
}

it("recovers graph rows and journal diffs after a lost reply, reusing the durable receipt", async () => {
  const doc = canonical(["tenant", "graph", "test", "1"]);
  const brainBytes = readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")));
  const guest = () => loadEngine(new WebAssembly.Module(wasmBytes));
  const open = (storage: MemoryStorage, sampleContext = () => ctx) => {
    const kit = graphKit(guest());
    const brain = createWasmBrainPort(new WebAssembly.Module(brainBytes));
    const host = createDurableHost({ doc, actor: "test", brain, kit, storage, engine: engineId,
      build: "test", tier: "graph", authorize: () => true, sampleContext });
    return { host, kit, brain };
  };
  class LostReply extends MemoryStorage {
    armed = false;
    override async commit(doc: string, proposal: Proposal) {
      const result = await super.commit(doc, proposal);
      if (this.armed && result.kind === "committed" && proposal.receipt.requestId === "delete") {
        throw new Error("Lost reply after commit");
      }
      return result;
    }
    override async receipt(doc: string, id: string) {
      const receipt = await super.receipt(doc, id);
      if (this.armed && id === "delete" && receipt) throw new Error("Receipt unavailable");
      return receipt;
    }
  }
  const storage = new LostReply();
  const warm = open(storage).host;
  const ab = edge("ab", "a", "b"), bc = edge("bc", "b", "c");
  const seed = { requestId: "seed", baseTx: "0", edits: additions([node("c"), node("a"), node("b")], [bc, ab]) };
  const pending = { requestId: "delete", baseTx: "1", edits: [{ op: "deleteNode", id: "b", cascade: true }] } satisfies
    { requestId: string; baseTx: string; edits: Edit[] };
  await warm.create({ requestId: "create" });
  await warm.apply(seed);
  const before = snapshot("1", [node("a"), node("b"), node("c")], [ab, bc]);
  const after = snapshot("2", [node("a"), node("c")]);
  storage.armed = true;
  await expect(warm.apply(pending)).rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: "delete" } });

  const bytes = storage.exportBytes();
  const cold = MemoryStorage.importBytes(bytes);
  const sampleContext = vi.fn(() => ctx);
  const { host, kit, brain } = open(cold, sampleContext);
  const plan = vi.spyOn(brain, "plan");
  const effects = [sampleContext, vi.spyOn(cold, "load"), vi.spyOn(cold, "commit"), vi.spyOn(kit, "apply")];
  const receipt = await cold.receipt(doc, "delete");
  expect(receipt?.tx).toBe("2");
  const replay = parseCanonical(canonical(pending)) as typeof pending;
  expect(await host.apply(replay)).toBe(receipt?.result);
  expect(plan).toHaveReturnedWith({ action: "reuse", tx: "2" });
  for (const effect of effects) expect(effect).not.toHaveBeenCalled();
  expect(cold.exportBytes()).toEqual(bytes);

  const digest = (state: State) => createHash("sha256").update(canonical(state)).digest("hex");
  expect(await host.read({ at: "1" })).toStrictEqual({ revision: { tx: "1", engine: engineId, digest: digest(before) }, state: before });
  expect(await host.read()).toStrictEqual({ revision: { tx: "2", engine: engineId, digest: digest(after) }, state: after });
  expect(kit.fork({ state: before })).toStrictEqual({ state: { ...before, tx: "0" } });
  const changes = await host.changesSince({ tx: "0" });
  expect(changes.changes.map(change => change.tx)).toEqual(["1", "2"]);
  const journal = await cold.range(doc, "0", "2");
  const states = [empty, before, after];
  compareQueries(journal.map((entry, i) => {
    const { op, edits } = parseCanonical(entry.operation) as { op: string; edits: Edit[] };
    return {
      input: request(op, { state: states[i], baseTx: entry.base!.tx, ctx: parseCanonical(entry.context), edits }),
      expected: { value: { state: states[i + 1], diff: changes.changes[i]!.diff } },
    };
  }));
  const diff = changes.changes[1]!.diff;
  const named = (type: "node" | "edge", key: string) => ({ element: { named: { namespace: `mayotray.graph.${type}`, key } } });
  expect(diff).toMatchObject({
    v: 1, baseTx: "1", tx: "2", constraints: [],
    nodes: [{ id: "b", before: node("b"), after: null }],
    edges: [{ id: "ab", before: ab, after: null }, { id: "bc", before: bc, after: null }],
  });
  expect(diff.changedInputs.map(canonical).sort()).toStrictEqual([
    named("node", "b"), named("edge", "ab"), named("edge", "bc"),
  ].map(canonical).sort());
  expect(diff.recomputedDependents).toStrictEqual([named("node", "a"), named("node", "c")]);
  expect(call(guest(), "shortestPath", { state: (await host.read()).state, from: "a", to: "c" })).toBeNull();
  expect(cold.exportBytes()).toEqual(bytes);
});
