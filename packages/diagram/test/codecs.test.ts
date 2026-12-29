import { createDiagram } from "@mayotray/diagram";
import type { DiagramState } from "@mayotray/diagram";
import { DiagramError, fromMermaid, toMermaid, toSvg } from "@mayotray/diagram/codecs";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { expect, it } from "vitest";

const refused = expect.objectContaining({ name: "DiagramError", code: "InvalidRequest" });
const tooLarge = expect.objectContaining({ name: "DiagramError", code: "LimitExceeded" });

const empty: DiagramState = {
  engine: "mayotray.diagram/1", schema: 1, tx: "0",
  ctx: { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" },
  nodes: [], edges: [], groups: [],
};
const a = { nodeId: "a:c", label: "Draft & A", entityId: "invoice:1" };
const b = { nodeId: "b.2", label: "Publish", entityId: null };
const go = { edgeId: "go", from: "a:c", to: "b.2", label: 'OK | "yes"', entityId: "job-9" };
const back = { edgeId: "go_back", from: "b.2", to: "a:c", label: "", entityId: null };
const group = { groupId: "ship-1", label: "Dispatch", nodeIds: ["a:c", "b.2"] };
const scene: DiagramState = {
  ...empty, tx: "7",
  nodes: [
    { ...a, box: { x: -120, y: 100, width: 112, height: 56 } },
    { ...b, box: { x: 144, y: 100, width: 112, height: 56 } },
  ],
  edges: [
    { ...go, points: [{ x: -8, y: 128 }, { x: 144, y: 128 }],
      labelBox: { x: 20, y: 116, width: 96, height: 24 } },
    { ...back, points: [{ x: 200, y: 156 }, { x: 200, y: 210 }, { x: -64, y: 210 }, { x: -64, y: 156 }],
      labelBox: null },
  ],
  groups: [{ ...group, box: { x: -136, y: 52, width: 408, height: 120 } }],
};

it("draws the measured scene, including negative positions and routes beyond all boxes", () => {
  const original = structuredClone(scene);
  const svg = toSvg(scene);
  expect(svg).toBe(toSvg(original));
  expect(scene).toEqual(original);
  expect(svg).toContain('viewBox="-160 28 456 206"');
  expect(svg).toContain('data-node-id="a:c" data-entity-id="invoice:1"');
  expect(svg).toContain('<rect x="-120" y="100" width="112" height="56" rx="8"');
  expect(svg).toContain('<rect x="20" y="116" width="96" height="24"');
  expect(svg).toContain('<text x="-120" y="68" text-anchor="start"');
  expect(svg).toContain('<text x="-64" y="128" text-anchor="middle"');
  expect(svg).toContain('<text x="68" y="128" text-anchor="middle"');
  expect(svg).toContain('textLength="80" lengthAdjust="spacingAndGlyphs" xml:space="preserve">OK | &quot;yes&quot;');
  expect(svg).toContain('<polyline points="200,156 200,210 -64,210 -64,156"');
  expect(svg).toContain('<polygon points="144,128 134,133 134,123"/>');
  expect(svg).toContain('<polygon points="-64,156 -59,166 -69,166"/>');
  expect(svg.match(/<text /g)).toHaveLength(4);
  expect(toSvg(empty)).toContain('viewBox="-24 -24 48 48"');
});

it("keeps labels inert and refuses invalid SVG geometry or attribute values", () => {
  const node = scene.nodes[0]!;
  const svg = toSvg({ ...empty, nodes: [{ ...node, label: `  </text><script>'&"  ` }] });
  expect(svg).toContain("  &lt;/text&gt;&lt;script&gt;&apos;&amp;&quot;  </text>");
  expect(svg).not.toContain("<script>");
  expect(svg).not.toMatch(/\b(?:href|style|onload)=/);
  for (const x of [NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER, '1" onload="run' as never]) {
    expect(() => toSvg({ ...empty, nodes: [{ ...node, box: { ...node.box, x } }] })).toThrow(TypeError);
  }
  const edge = scene.edges[0]!;
  for (const bad of [{ ...edge, points: [] }, { ...edge, labelBox: null }, { ...edge, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }]) {
    expect(() => toSvg({ ...scene, edges: [bad] })).toThrow(TypeError);
  }
  for (const exportScene of [toSvg, toMermaid]) {
    expect(() => exportScene({ ...empty, nodes: [{ ...node, entityId: 'x" onload="run' }] })).toThrow(TypeError);
    expect(() => exportScene({ ...scene, groups: [...scene.groups, { ...scene.groups[0]!, groupId: "z" }] })).toThrow(TypeError);
    expect(() => exportScene({ ...scene, nodes: [] })).toThrow(TypeError);
  }
});

it("expresses the graph in Mermaid statements and reimports edits, not layout or hidden state", () => {
  const original = structuredClone(scene);
  const text = toMermaid(scene);
  expect(text).toBe(`flowchart LR
  subgraph g_ship_451 ["Dispatch"]
    n_a_58c["Draft #38; A"]
    %% entity n_a_58c invoice:1
    n_b_462["Publish"]
  end
  n_a_58c e_go@-->|"OK #124; #34;yes#34;"| n_b_462
  %% entity e_go job-9
  n_b_462 e_go_95back@--> n_a_58c
`);
  expect(scene).toEqual(original);
  expect(toMermaid({ ...scene, tx: "9", nodes: scene.nodes.map(n => ({ ...n, box: { ...n.box, y: 101 } })) })).toBe(text);
  const edits = [
    { op: "addNode", node: a }, { op: "addNode", node: b },
    { op: "connect", edge: go }, { op: "connect", edge: back }, { op: "group", group },
  ];
  expect(fromMermaid(text.replaceAll("\n", "\r\n"))).toEqual(edits);
  expect(fromMermaid(text.replace("Publish", "Ship"))[1]).toEqual({ op: "addNode", node: { ...b, label: "Ship" } });
  expect(fromMermaid(toMermaid(empty))).toEqual([]);
});

it("round-trips all printable ASCII, literal escape sequences, whitespace and reserved words", () => {
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join("");
  for (const label of [ascii.slice(0, 64), ascii.slice(64), "  #34;  %%{init}%%  ", "`Hi`", " ".repeat(64), "|".repeat(64)]) {
    const node = { nodeId: "_".repeat(64), label, entityId: "end" };
    const text = toMermaid({ ...empty, nodes: [{ ...node, box: scene.nodes[0]!.box }] });
    expect(text).not.toContain("%%{");
    expect(fromMermaid(text)).toEqual([{ op: "addNode", node }]);
  }
});

it("sorts imported rows and memberships by decoded ID and keeps parallel edge identities", () => {
  const edits = fromMermaid(`flowchart LR
subgraph g_jobs ["Jobs"]
  n_b["B"]
  n__45["A"]
end
n_b e_z@--> n__45
n_b e_a@--> n__45`);
  expect(edits).toMatchObject([
    { op: "addNode", node: { nodeId: "-" } }, { op: "addNode", node: { nodeId: "b" } },
    { op: "connect", edge: { edgeId: "a" } }, { op: "connect", edge: { edgeId: "z" } },
    { op: "group", group: { groupId: "jobs", nodeIds: ["-", "b"] } },
  ]);
});

it("imports both flowchart headers, normalizes direction and reports ignored presentation in source order", () => {
  for (const keyword of ["graph", "flowchart"]) {
    for (const direction of ["LR", "TD", "TB", "BT", "RL"]) {
      const source = `${keyword} ${direction}\nA[Draft] --> B`;
      const { edits, losses } = fromMermaid(source, { report: true });
      expect(edits).toEqual(fromMermaid(source));
      expect(edits).toMatchObject([
        { node: { nodeId: "A", label: "Draft" } }, { node: { nodeId: "B", label: "B" } },
        { edge: { from: "A", to: "B", label: "" } },
      ]);
      expect(losses).toEqual(direction === "LR" ? [] : [{ code: "NormalizedDirection", line: 1, detail: direction }]);
    }
  }
  const text = `---
config:
  layout: ignored
---
%%{init: {}}%%
%% a comment
graph LR; %% default direction
classDef accent fill:#369;
subgraph phase["Résumé"]
  A([Début])-->B(Ready):::accent
  B -- next --> C{OK?}
end
C -->|yes| D
C -->|"no"| E[Revise]; %% ordinary comment
D((Done))
class A accent;
style A fill:red
linkStyle 0 stroke:blue;`;
  const { edits, losses } = fromMermaid(text.replaceAll("\n", "\r\n"), { report: true });
  expect(edits).toMatchObject([
    ...["Début", "Ready", "OK?", "Done", "Revise"].map(label => ({ op: "addNode", node: { label } })),
    ...["", "next", "yes", "no"].map(label => ({ op: "connect", edge: { label } })),
    { op: "group", group: { groupId: "phase", label: "Résumé", nodeIds: ["A", "B", "C"] } },
  ]);
  expect(losses.map(({ code, line, detail }) => [code, line, detail])).toEqual([
    ["IgnoredFrontmatter", 1, "YAML"], ["IgnoredDirective", 5, "%%{...}%%"], ["IgnoredStyle", 8, "classDef"],
    ["FlattenedShape", 10, "([])"], ["FlattenedShape", 10, "()"], ["IgnoredStyle", 10, ":::"],
    ["FlattenedShape", 11, "{}"], ["FlattenedShape", 15, "(())"], ["IgnoredStyle", 16, "class"],
    ["IgnoredStyle", 17, "style"], ["IgnoredStyle", 18, "linkStyle"],
  ]);
  expect(fromMermaid(toMermaid(scene), { report: true }).losses).toEqual([]);
});

it("keeps implicit, named and parallel arrows distinct even when names appear later", () => {
  const { edits, losses } = fromMermaid(`flowchart TD
  a --> b --> a
  a e1@-->|again| b
  b["Later"]
  b@{ shape: diam}
  b --> b`, { report: true });
  expect(edits).toMatchObject([
    { node: { nodeId: "a" } }, { node: { nodeId: "b", label: "Later" } },
    { edge: { edgeId: "e1", from: "a", to: "b", label: "again" } },
    { edge: { edgeId: "e2", from: "a", to: "b", label: "" } },
    { edge: { edgeId: "e3", from: "b", to: "a", label: "" } },
    { edge: { edgeId: "e4", from: "b", to: "b", label: "" } },
  ]);
  expect(losses.at(-1)).toEqual({ code: "FlattenedShape", line: 5, detail: "diam" });
});

it("bounds UTF-8 bytes, lines and decoded labels independently", () => {
  for (const label of ["é", "x".repeat(128), "|".repeat(128), "測".repeat(42) + "é", "🙂".repeat(32)]) {
    const node = { nodeId: "a", label, entityId: null };
    const text = toMermaid({ ...empty, nodes: [{ ...node, box: scene.nodes[0]!.box }] });
    expect(fromMermaid(text)).toEqual([{ op: "addNode", node }]);
  }
  for (const label of ["x".repeat(129), "測".repeat(43), "🙂".repeat(33), "\ud800", "\u0000", "\u0085", "\u2028", "\ufffe"]) {
    expect(() => fromMermaid(`graph TD\nA["${label}"]`)).toThrow(refused);
    expect(() => toSvg({ ...empty, nodes: [{ ...scene.nodes[0]!, label }] })).toThrow(TypeError);
  }
  const lines = "flowchart TD\n" + "%%\n".repeat(4095);
  expect(fromMermaid(lines)).toEqual([]);
  expect(() => fromMermaid(lines + "A")).toThrow(tooLarge);
  const bytes = "graph LR\n%% " + "é".repeat(262138);
  expect(fromMermaid(bytes)).toEqual([]);
  expect(() => fromMermaid(bytes + "a")).toThrow(tooLarge);
});

it("rejects unsupported syntax, ambiguous identity and malformed references without partial edits", () => {
  const header = 'flowchart LR\nn_a["A"]\n';
  for (const suffix of [
    'n_a["B"]', 'n_b[""]', 'n_b["#10;"]', 'n_b["#65;"]', 'n_b["<br>"]', 'n__65["A"]',
    `n_b["${"x".repeat(129)}"]`, `n_${"x".repeat(65)}["A"]`, 'n_b["B"]; click n_a "url"',
    "n_a -->", "n_a e_a@--> n_b", "n_a e_a@--> n_a\nn_a e_a@--> n_a", "end",
    'subgraph g_b ["B"]\nend', 'subgraph g_b ["B"]\nn_b["B"]',
    'subgraph g_b ["B"]\nsubgraph g_c ["C"]\nn_c["C"]\nend\nend',
    "subgraph jobs\nB\nend\njobs --> B", "jobs --> B\nsubgraph jobs\nC\nend",
    'subgraph g_b ["B"]\nn_a["A"]\nend', "%% entity n_b x", "%% entity n_a x\n%% entity n_a y",
    "%%{init: {}}", 'click n_a "url"', "a[Alias clash]", "b([Broken]", "b{Broken)", "b -->|empty", "b -->|| c",
  ]) {
    expect(() => fromMermaid(header + suffix), suffix).toThrow(refused);
  }
  expect(fromMermaid(header + "n_a --> n_a")).toMatchObject([{ node: { nodeId: "a" } }, { edge: { from: "a", to: "a" } }]);
  expect(fromMermaid("flowchart TD")).toEqual([]);
  for (const text of ["flowchart XX", "---\ntitle: unfinished\ngraph LR", "erDiagram", "%% only comments"]) {
    expect(() => fromMermaid(text)).toThrow(refused);
  }
  expect(() => fromMermaid(header + "\n".repeat(4096))).toThrow(tooLarge);
  expect(() => fromMermaid(header + " ".repeat(512 * 1024))).toThrow(tooLarge);
});

it("bounds all three row kinds without truncating the largest supported graph", () => {
  const nodes = Array.from({ length: 128 }, (_, i) => `n_${i}["A"]`);
  const groups = nodes.slice(0, 32).map((n, i) => `subgraph g_${i} ["G"]\n${n}\nend`);
  const edges = Array.from({ length: 256 }, (_, i) => `n_0 e_${i}@--> n_1`);
  const text = ["flowchart LR", ...groups, ...nodes.slice(32), ...edges].join("\n");
  expect(fromMermaid(text)).toHaveLength(416);
  expect(() => fromMermaid(`${text}\nn_128["A"]`)).toThrow(refused);
  expect(() => fromMermaid(`${text}\nn_0 e_256@--> n_1`)).toThrow(refused);
  expect(() => fromMermaid(text.replace('n_32["A"]', 'subgraph g_32 ["G"]\nn_32["A"]\nend'))).toThrow(refused);
});

it("keeps hand-written n_, e_ and g_ IDs literal and decodes them only in exported documents", () => {
  const ids = (text: string) => fromMermaid(text).map(edit =>
    edit.op === "addNode" ? edit.node.nodeId : edit.op === "connect" ? edit.edge : edit.op === "group" ? edit.group.groupId : edit);
  expect(ids("flowchart LR\n  n_user[Alice]\n  user[Bob]\n  n_user --> user\n")).toEqual([
    "n_user", "user", { edgeId: "e1", from: "n_user", to: "user", label: "", entityId: null },
  ]);
  expect(ids("flowchart LR\n  n_foo_bar[Hello]\n")).toEqual(["n_foo_bar"]);
  expect(ids('flowchart LR\n  n_foo_bar["Hello"]\n  n_foo["Hi"]\n')).toEqual(["n_foo", "n_foo_bar"]);
  expect(ids('flowchart LR\n  n_user["Alice"] --> n_db["Data"]\n')).toMatchObject(["n_db", "n_user", { from: "n_user", to: "n_db" }]);
  expect(ids("flowchart LR\n  n_a --> n_b\n")).toMatchObject(["n_a", "n_b", { from: "n_a", to: "n_b" }]);
  expect(ids("graph LR\nsubgraph g_my_team\n  a\nend\na e_main_path@--> b\n")).toMatchObject(["a", "b", { edgeId: "e_main_path" }, "g_my_team"]);
  const diagram = createDiagram({ wasm: loadDiagramWasm() });
  const base = diagram.init({ ctx: empty.ctx }).state;
  const names = ["n_user", "user", "n_foo_bar", "n_n_95user", "a:b"];
  const { state } = diagram.apply({
    state: base, baseTx: base.tx, ctx: empty.ctx,
    edits: names.map(nodeId => ({ op: "addNode", node: { nodeId, label: "[(x)]", entityId: null } })),
  });
  expect(ids(toMermaid(state))).toEqual([...names].sort());
  expect(ids(`---\ntitle: Edited\n---\n${toMermaid(state).replace("LR", "TD")}  extra[New]\n`)).toEqual([...names, "extra"].sort());
});

it("refuses every lossy import in strict mode and returns all losses in partial mode", () => {
  const lossless = 'flowchart LR\n  A["Draft"] --> B[Publish]';
  expect(fromMermaid(lossless, { mode: "strict" })).toEqual(fromMermaid(lossless));
  expect(fromMermaid(lossless, { mode: "partial" })).toEqual({ edits: fromMermaid(lossless), losses: [] });
  expect(fromMermaid(toMermaid(scene), { mode: "strict" })).toEqual(fromMermaid(toMermaid(scene)));
  for (const [text, code, detail] of [
    ["---\ntitle: Hidden\n---\nflowchart LR\nA", "IgnoredFrontmatter", "YAML"],
    ["%%{init: {}}%%\nflowchart LR\nA", "IgnoredDirective", "%%{...}%%"],
    ["flowchart TB\nA", "NormalizedDirection", "TB"],
    ["flowchart LR\nA\nstyle A fill:#f9f", "IgnoredStyle", "style"],
    ["flowchart LR\nA:::accent", "IgnoredStyle", ":::"],
    ["flowchart LR\nA((Alice))", "FlattenedShape", "(())"],
    ["flowchart LR\nA[(DB)]", "FlattenedShape", "[()]"],
    ["flowchart LR\nA[/Input/]", "FlattenedShape", "[//]"],
    ["flowchart LR\nA@{ shape: diam }", "FlattenedShape", "diam"],
  ] as const) {
    const { edits, losses } = fromMermaid(text, { mode: "partial" });
    expect(losses, text).toMatchObject([{ code, detail }]);
    expect(edits).toEqual(fromMermaid(text));
    expect(() => fromMermaid(text, { mode: "strict" }), text).toThrow(expect.objectContaining({
      name: "DiagramError", code: "InvalidRequest", details: { losses },
    }));
  }
  expect(fromMermaid("flowchart LR\nA[(DB)]\nB[/Input/]")).toMatchObject([{ node: { label: "DB" } }, { node: { label: "Input" } }]);
});

it("reports import failures as typed errors that name the line or limit", () => {
  const failure = (text: unknown, options?: object) => {
    try { fromMermaid(text as string, options as never); } catch (error) { return error; }
  };
  const syntax = failure("flowchart LR\nA -->");
  expect(syntax).toBeInstanceOf(DiagramError);
  expect(syntax).toMatchObject({ code: "InvalidRequest", details: { line: 2 }, cause: expect.any(SyntaxError) });
  expect(failure("flowchart LR\n" + "\n".repeat(4096))).toMatchObject({
    code: "LimitExceeded", details: { reason: "lines", observed: 4097, limit: 4096 },
  });
  expect(failure("x".repeat(524289))).toMatchObject({
    code: "LimitExceeded", details: { reason: "bytes", observed: 524289, limit: 524288 },
  });
  for (const error of [failure(undefined), failure("graph LR", { mode: "lenient" }), failure("graph LR\nA\u0000")]) {
    expect(error).toBeInstanceOf(DiagramError);
    expect(error).toMatchObject({ code: "InvalidRequest" });
  }
});
