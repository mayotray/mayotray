import { createDiagram } from "@mayotray/diagram";
import type { DiagramEdit } from "@mayotray/diagram";
import { toSvg } from "@mayotray/diagram/codecs";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { importDot } from "@mayotray/graph/dot";
import { expect, it } from "vitest";

it("refuses DOT line breaks in Diagram labels but renders literal escape text", () => {
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const diagram = createDiagram({ wasm: loadDiagramWasm() });
  const { state } = diagram.init({ ctx });
  function render(dot: string) {
    const edits = importDot(dot).nodes.map(({ id, properties }): DiagramEdit => {
      const label = properties.find(property => property.key === "label")?.value;
      return { op: "addNode", node: { nodeId: id, label: label?.kind === "text" ? label.value : id } };
    });
    return toSvg(diagram.apply({ state, ctx, baseTx: state.tx, edits }).state);
  }
  expect(() => render(String.raw`digraph { a [label="Line 1\nLine 2"] }`))
    .toThrow(expect.objectContaining({ code: "InvalidEdit", details: { id: "a" } }));
  expect(render(String.raw`digraph { a [label="Line 1\\nLine 2"] }`))
    .toContain(String.raw`>Line 1\nLine 2</text>`);
});
