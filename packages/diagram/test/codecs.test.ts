import type { DiagramState } from "@mayotray/diagram";
import { fromMermaid, toMermaid, toSvg } from "@mayotray/diagram/codecs";
import { expect, it } from "vitest";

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

it("rejects unsupported syntax, ambiguous identity and malformed references without partial edits", () => {
  const header = 'flowchart LR\nn_a["A"]\n';
  for (const suffix of [
    'n_a["B"]', 'n_b[""]', 'n_b["#10;"]', 'n_b["#65;"]', 'n_b["<br>"]', 'n_b["é"]', 'n__65["A"]',
    `n_b["${"x".repeat(65)}"]`, `n_${"x".repeat(65)}["A"]`, 'n_b["B"]; click n_a "url"',
    "n_a --> n_a", "n_a e_a@--> n_b", "n_a e_a@--> n_a\nn_a e_a@--> n_a", "end",
    'subgraph g_b ["B"]\nend', 'subgraph g_b ["B"]\nn_b["B"]',
    'subgraph g_b ["B"]\nsubgraph g_c ["C"]\nn_c["C"]\nend\nend',
    'subgraph g_b ["B"]\nn_a["A"]\nend', "%% entity n_b x", "%% entity n_a x\n%% entity n_a y",
    "%%{init: {}}%%", "style n_a fill:red", 'click n_a "url"', "%% unknown",
  ]) {
    expect(() => fromMermaid(header + suffix), suffix).toThrow(SyntaxError);
  }
  expect(() => fromMermaid("flowchart TD")).toThrow(SyntaxError);
  expect(() => fromMermaid(header + "\n".repeat(1024))).toThrow(RangeError);
  expect(() => fromMermaid(header + " ".repeat(512 * 1024))).toThrow(RangeError);
});

it("bounds all three row kinds without truncating the largest supported graph", () => {
  const nodes = Array.from({ length: 128 }, (_, i) => `n_${i}["A"]`);
  const groups = nodes.slice(0, 32).map((n, i) => `subgraph g_${i} ["G"]\n${n}\nend`);
  const edges = Array.from({ length: 256 }, (_, i) => `n_0 e_${i}@--> n_1`);
  const text = ["flowchart LR", ...groups, ...nodes.slice(32), ...edges].join("\n");
  expect(fromMermaid(text)).toHaveLength(416);
  expect(() => fromMermaid(`${text}\nn_128["A"]`)).toThrow(SyntaxError);
  expect(() => fromMermaid(`${text}\nn_0 e_256@--> n_1`)).toThrow(SyntaxError);
  expect(() => fromMermaid(text.replace('n_32["A"]', 'subgraph g_32 ["G"]\nn_32["A"]\nend'))).toThrow(SyntaxError);
});
