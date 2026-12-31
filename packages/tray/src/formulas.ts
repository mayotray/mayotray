import type { Doc } from "@mayotray/host";
import type { LinkSpec } from "@mayotray/link";
import { inFormulaRef, type Addr, type FormulaGraph, type FormulaRef } from "@mayotray/sheet";
import type { DependencyProjection } from "./types.js";

const key = ({ sheetId, row, col }: Addr) => `${sheetId}/${row}/${col}`;

export function formulaDependencies(doc: Doc, graph: FormulaGraph, links: readonly LinkSpec[]): DependencyProjection {
  const result: DependencyProjection = { dependencies: [], uncertain: [], incomplete: graph.incomplete };
  if (graph.incomplete) return result;
  const uncertain = new Set(graph.uncertain.map(key));
  const inputs = new Map<string, FormulaRef[]>();
  const cells = new Map<string, Addr>();
  const targets = new Set<string>();
  for (const { output, input } of graph.edges) {
    const id = key(output);
    cells.set(id, output);
    const refs = inputs.get(id) ?? [];
    refs.push(input);
    inputs.set(id, refs);
  }
  for (const addr of graph.uncertain) cells.set(key(addr), addr);
  for (const { target } of links) {
    if (target.doc !== doc || !("sheetCell" in target.element)) continue;
    const addr = target.element.sheetCell;
    targets.add(key(addr));
    cells.set(key(addr), addr);
  }
  let budget = 1_000_000;
  const resolved = new Map<string, boolean>();
  for (const { source, id } of links) {
    if (source.doc !== doc || !("sheetCell" in source.element)) continue;
    const root = key(source.element.sheetCell);
    if (!resolved.has(root)) {
      const seen = new Set([root]);
      let dynamic = false;
      for (const current of seen) {
        if (uncertain.has(current)) dynamic = true;
        if (current !== root && targets.has(current)) {
          if (result.dependencies.length === 1024) return { dependencies: [], uncertain: [], incomplete: true };
          result.dependencies.push({ doc, input: { sheetCell: cells.get(current)! }, output: source.element });
        }
        for (const ref of inputs.get(current) ?? []) {
          budget -= "row" in ref ? 1 : cells.size;
          if (budget < 0) {
            return { dependencies: [], uncertain: [], incomplete: true };
          }
          if ("row" in ref) seen.add(key(ref));
          else for (const [candidate, addr] of cells) if (inFormulaRef(ref, addr)) seen.add(candidate);
        }
      }
      resolved.set(root, dynamic);
    }
    if (resolved.get(root)) result.uncertain.push(id);
  }
  return result;
}
