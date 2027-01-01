import { createGraph } from "@mayotray/graph";
import type { Edit, GraphContext, Node, Property } from "@mayotray/graph";
import { exportDot, GraphInterchangeError, importDot } from "@mayotray/graph/dot";
import type { GraphInterchangeErrorCode, GraphInterchangeInput } from "@mayotray/graph/dot";
import { exportJgf, GraphInterchangeError as JgfError, importJgf } from "@mayotray/graph/jgf";
import { loadGraphWasm } from "@mayotray/graph/node";
import { expect, it } from "vitest";

const ctx: GraphContext = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const label = (value: string): Property => ({ key: "label", value: { kind: "text", value } });
const node = (id: string, kind = "node", properties: Property[] = []): Node => ({ id, kind, properties });
const codecs = [
  { name: "DOT", encode: exportDot, decode: importDot },
  { name: "JGF", encode: exportJgf, decode: importJgf },
];

function refused(run: () => unknown, code: GraphInterchangeErrorCode) {
  expect(run).toThrow(GraphInterchangeError);
  expect(run).toThrow(expect.objectContaining({ code }));
}

it.each(codecs)("$name rebuilds an identical graph in a fresh Wasm guest", ({ encode, decode }) => {
  const wasm = loadGraphWasm();
  const original = createGraph({ wasm });
  const fresh = createGraph({ wasm });
  const source = 'source \\" // #';
  const middle = "mid\\";
  const target = "🎯";
  const edits: Edit[] = [
    ...[
      node(target), node("\ue000"), node("_mayotray_mid%5C"),
      node(source, "input\\", [
        label('<FILE> "\r\nnext\\N\t\0'),
        { key: "max", value: { kind: "int", value: Number.MAX_SAFE_INTEGER } },
        { key: "__proto__", value: { kind: "bool", value: false } },
        { key: "absent", value: { kind: "null" } },
        { key: "min", value: { kind: "int", value: Number.MIN_SAFE_INTEGER } },
      ]),
      node(middle, '"graph"'),
    ].map((value): Edit => ({ op: "addNode", node: value })),
    { op: "addEdge", edge: { id: "b", from: source, to: middle, kind: "depends", weight: 2147483647 } },
    { op: "addEdge", edge: { id: 'a\\"', from: source, to: middle, kind: "depends", weight: 0,
      properties: [label("primary"), { key: "weight", value: { kind: "int", value: 42 } }] } },
    { op: "addEdge", edge: { id: "c", from: middle, to: target, kind: "depends", weight: null,
      properties: [{ key: "label", value: { kind: "null" } }] } },
    { op: "addEdge", edge: { id: "self", from: middle, to: middle, kind: "observes", weight: null } },
  ];
  const { state } = original.apply({ ...original.init({ ctx }), baseTx: "0", ctx, edits });
  const text = encode(state);
  expect(encode({ nodes: state.nodes.toReversed().map(n => ({ ...n, properties: n.properties.toReversed() })),
    edges: state.edges.toReversed() })).toBe(text);
  const imported = decode(text);
  expect(imported).toEqual({ directed: true, nodes: state.nodes, edges: state.edges });
  expect(encode(imported)).toBe(text);
  const { state: restored } = fresh.apply({ ...fresh.init({ ctx }), baseTx: "0", ctx, edits: [
    ...imported.nodes.map((value): Edit => ({ op: "addNode", node: value })),
    ...imported.edges.map((edge): Edit => ({ op: "addEdge", edge })),
  ] });
  expect(restored).toEqual(state);
  expect(fresh.validate({ state: restored })).toEqual({ tx: "1" });
  const path = { from: source, to: target, edgeKinds: ["depends"] };
  const fromSource = { nodeIds: [source], edgeKinds: ["depends"] };
  const toTarget = { nodeIds: [target] };
  expect(original.shortestPath({ state, ...path })).toEqual({
    cost: 1, path: { nodes: [source, middle, target], edges: ['a\\"', "c"] },
  });
  expect(fresh.shortestPath({ state: restored, ...path })).toEqual(original.shortestPath({ state, ...path }));
  expect(fresh.blastRadius({ state: restored, ...fromSource })).toEqual(original.blastRadius({ state, ...fromSource }));
  expect(fresh.upstreamLineage({ state: restored, ...toTarget })).toEqual(original.upstreamLineage({ state, ...toTarget }));
  expect(fresh.stronglyConnectedComponents({ state: restored })).toEqual(original.stronglyConnectedComponents({ state }));
});

it("parses handwritten DOT, including comments, concatenation, defaults, implicit nodes, and chains", () => {
  const text = String.raw`# line
    StRiCt DiGraph "G" {
      graph [rankdir=LR]
      fontsize=9;
      node [kind=asset];
      edge [kind=depends]
      "a" + " b" [label="/* literal */ // # \"quote\"" color=red];
      "a b" -> 2 -> c [weight=0] // comment
      /* comment */ 2 [kind=middle]; c -> c [id="edge:1", kind=loop]
    }`;
  expect(importDot(text)).toEqual({ directed: true, nodes: [
    node("2", "middle"), node("a b", "asset", [
      { key: "color", value: { kind: "text", value: "red" } }, label('/* literal */ // # "quote"'),
    ]), node("c", "asset"),
  ], edges: [
    { id: "edge:1", from: "c", to: "c", kind: "loop", weight: null, properties: [] },
    { id: "edge:2", from: "a b", to: "2", kind: "depends", weight: 0, properties: [] },
    { id: "edge:3", from: "2", to: "c", kind: "depends", weight: 0, properties: [] },
  ] });
  expect(importDot('digraph { a [label="one\\\r\ntwo"] }').nodes).toEqual([node("a", "node", [label("onetwo")])]);
});

it("decodes DOT label escapes after string lexing and re-encodes the visible labels once", () => {
  const graph = importDot(String.raw`digraph {
    node [label="Line 1\nLine 2\lLine 3\rLine 4 \"quote\" \\n \q \🙂", tooltip="Literal\n\\N"];
    b [label="Joined " + "ends in \\\""];
    a -> b [label="Edge\rnext\\"];
  }`);
  const tooltip: Property = { key: "tooltip", value: { kind: "text", value: String.raw`Literal\n\\N` } };
  expect(graph.nodes).toEqual([
    node("a", "node", [label('Line 1\nLine 2\nLine 3\nLine 4 "quote" \\n q 🙂'), tooltip]),
    node("b", "node", [label('Joined ends in \\"'), tooltip]),
  ]);
  expect(graph.edges[0]?.properties).toEqual([label("Edge\nnext\\")]);
  const dot = exportDot(graph);
  expect(dot).toContain(String.raw`label="Line 1\nLine 2\nLine 3\nLine 4 \"quote\" \\n q 🙂"`);
  expect(dot).toContain(String.raw`label="Edge\nnext\\"`);
  expect(importDot(dot)).toEqual(graph);
  expect(exportDot(importDot(dot))).toBe(dot);
});

it("keeps the exact property payload authoritative over a DOT display label", () => {
  const nodes = [node("a", "node", [label("Literal \\N and \\n\r\nnext\t")])];
  const dot = exportDot({ nodes, edges: [] });
  expect(dot).toContain(String.raw`label="Literal \\N and \\n\nnext�"`);
  const changedDisplay = dot.replace(String.raw`label="Literal \\N and \\n\nnext�"`, String.raw`label="\N"`);
  expect(importDot(changedDisplay).nodes).toEqual(nodes);
});

it("preserves undirected data without manufacturing directed edges", () => {
  const input = importDot('graph "plain" { b -- a [weight=3]; a -- b }');
  expect(input.directed).toBe(false);
  expect(input.edges.map(({ from, to }) => [from, to])).toEqual([["b", "a"], ["a", "b"]]);
  expect(exportDot(input)).toContain('"b" -- "a"');
  expect(importDot(exportDot(input))).toEqual(input);
  expect(importJgf(exportJgf(input))).toEqual(input);
});

it("uses only safe Graphviz attributes on export; values remain data", () => {
  const text = exportDot({ nodes: [node('a"; bad -> injected; "', "node", [
    label('<IMG SRC="x"/>\\N\n'), { key: "image", value: { kind: "text", value: "/not/a/file" } },
    { key: "URL", value: { kind: "text", value: "https://example.test" } },
  ])], edges: [] });
  expect(text).toContain(String.raw`"a\"; bad -> injected; \""`);
  expect(text).toContain(String.raw`label="<IMG SRC=\"x\"/>\\N\n"`);
  expect(text).not.toMatch(/\b(?:image|URL)=/);
  expect(importDot(text).nodes.map(entry => entry.id)).toEqual(['a"; bad -> injected; "']);
});

it.each([
  ["digraph { a -- b }", "InvalidSyntax"],
  ["graph { a -> b }", "InvalidSyntax"],
  ["graph { a [x] }", "InvalidSyntax"],
  ["graph { a [x=1 y=2,,] }", "InvalidSyntax"],
  ["graph { a [x=1][x=2] }", "InvalidGraph"],
  ['digraph { a -> b [weight="0.00000000000000000001"]; }', "InvalidGraph"],
  ['digraph { a -> b [weight="1\n"] }', "InvalidGraph"],
  ["digraph { a -> b [weight=2147483648] }", "InvalidGraph"],
  ["digraph { a -> b [id=x] b -> a [id=x] }", "InvalidGraph"],
  ['digraph { a [mayotray_id="b"] }', "InvalidGraph"],
  ["digraph { /*", "InvalidSyntax"],
  ['digraph { "unterminated', "InvalidSyntax"],
  ["digraph { 123x }", "InvalidSyntax"],
  ["digraph {} digraph {}", "InvalidSyntax"],
  ["digraph { a [label=<<b>html</b>>] }", "UnsupportedFeature"],
  [String.raw`digraph { a [label="\N"] }`, "UnsupportedFeature"],
  [String.raw`digraph G { node [label="\G"]; a }`, "UnsupportedFeature"],
  [String.raw`digraph { a [label="\L"] }`, "UnsupportedFeature"],
  [String.raw`digraph { a -> b [label="\E"] }`, "UnsupportedFeature"],
  [String.raw`digraph { a -> b [label="\T"] }`, "UnsupportedFeature"],
  [String.raw`digraph { a -> b [label="\H"] }`, "UnsupportedFeature"],
  ["digraph { subgraph cluster_q { b } }", "UnsupportedFeature"],
  ["digraph { a:p -> b }", "UnsupportedFeature"],
  ["strict graph { a -- b; b -- a }", "UnsupportedFeature"],
] as const)("refuses DOT input %s (%s)", (text, code) => refused(() => importDot(text), code));

it("accepts the JGF v2 node map and edge array, retaining IDs, exact scalars, and portable labels", () => {
  const text = `{"graph":{"label":"ignored title","nodes":{"__proto__":{"label":"source","metadata":{"kind":"asset",
    "rank":9007199254740991,"properties":{"__proto__":true}}},"2":{},"10":{}},
    "edges":[{"source":"__proto__","target":"2","relation":"feeds","metadata":{"weight":0}},
    {"id":"edge:1","source":"2","target":"10","label":"produces","directed":true}]}}`;
  const imported = importJgf(text);
  expect(imported).toEqual({ directed: true, nodes: [
    node("10"), node("2"), node("__proto__", "asset", [
      { key: "__proto__", value: { kind: "bool", value: true } },
      label("source"), { key: "rank", value: { kind: "int", value: 9007199254740991 } },
    ]),
  ], edges: [
    { id: "edge:1", from: "2", to: "10", kind: "edge", weight: null, properties: [label("produces")] },
    { id: "edge:2", from: "__proto__", to: "2", kind: "feeds", weight: 0, properties: [] },
  ] });
  const encoded = exportJgf(imported);
  expect(encoded.indexOf('"10":')).toBeLessThan(encoded.indexOf('"2":'));
  expect(JSON.parse(encoded).graph.edges[1]).toMatchObject({ source: "__proto__", target: "2", relation: "feeds",
    metadata: { weight: 0 } });
  expect(importJgf(encoded)).toEqual(imported);
  expect(importJgf('{"graph":{}}')).toEqual({ directed: true, nodes: [], edges: [] });
  expect(JgfError).toBe(GraphInterchangeError);
});

it.each([
  ['{"graph": {"nodes": []}}', "InvalidGraph"],
  ['{"graph": {"edges": {}}}', "InvalidGraph"],
  ['{"graph": {"directed": "true"}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": null}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"label":null}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"bad": "field"}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {}, "\\u0061": {}}}}', "InvalidSyntax"],
  ['{"graph": {"nodes": {"\\ud800": {}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"metadata":{"score":9007199254740992}}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"metadata":{"score":1.00000000000000001}}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"metadata":{"score":1e0}}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"metadata":{"type":{"x":1}}}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {"label":"a","metadata":{"properties":{"label":"b"}}}}}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {}}, "edges":[{"source":"a","target":"missing"}]}}', "InvalidGraph"],
  ['{"graph": {"nodes": {"a": {}}, "edges":[{"source":"a","target":"a","directed":false}]}}', "UnsupportedFeature"],
  ['{"graph": {"hyperedges":[]}}', "UnsupportedFeature"],
  ['{"graphs":[]}', "UnsupportedFeature"],
  ['{"graph":{},}', "InvalidSyntax"],
  ['{"graph":{}} trailing', "InvalidSyntax"],
  ['{"graph": {"metadata":{"deep":[[[[[[[[0]]]]]]]]}}}', "LimitExceeded"],
] as const)("refuses JGF input %s (%s)", (text, code) => refused(() => importJgf(text), code));

it.each(codecs)("$name enforces UTF-8, record, and document budgets", ({ encode, decode }) => {
  const empty = { nodes: [], edges: [] };
  refused(() => encode({ ...empty, nodes: [node("🎯".repeat(65))] }), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: [node("n", "k", [label("ä".repeat(2049))])] }), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: [node("n", "k", Array.from({ length: 33 }, (_, i) => ({
    key: `${i}`, value: { kind: "null" },
  })))] }), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: Array.from({ length: 1025 }, (_, i) => node(`${i}`)) }), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: [node("n")], edges: Array.from({ length: 4097 }, (_, i) => ({
    id: `${i}`, from: "n", to: "n", kind: "edge", weight: 0, properties: [],
  })) }), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: Array.from({ length: 540 }, (_, i) => node(`${i}`, "k", [label("x".repeat(4096))])) }),
    "LimitExceeded");
  refused(() => decode(" ".repeat(8 * 1024 * 1024 + 1)), "LimitExceeded");
  refused(() => decode("é".repeat(4 * 1024 * 1024 + 1)), "LimitExceeded");
  refused(() => encode({ ...empty, nodes: Array<Node>(1) }), "InvalidGraph");
  refused(() => encode({ ...empty, nodes: [node("x"), node("x")] }), "InvalidGraph");
  refused(() => encode(null as unknown as GraphInterchangeInput), "InvalidGraph");
});
