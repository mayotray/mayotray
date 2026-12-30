import type { Dependency, ElementRef } from "@mayotray/link";
import type { Addr, Snapshot } from "@mayotray/sheet";
import { formulaGraphWithoutCycles, type FormulaRef } from "@mayotray/sheet";
import type { Doc } from "@mayotray/host";

function elementOf(ref: FormulaRef): ElementRef {
  if ("r1" in ref) {
    return { sheetRange: { sheetId: ref.sheetId, r1: ref.r1, c1: ref.c1, r2: ref.r2, c2: ref.c2 } };
  }
  return { sheetCell: { sheetId: ref.sheetId, row: ref.row, col: ref.col } };
}

export function formulaDependencies(doc: Doc, state: Snapshot, cycles: readonly Addr[][] = []): Dependency[] {
  return formulaGraphWithoutCycles(state, cycles).edges.map(edge => ({
    doc,
    input: elementOf(edge.input),
    output: { sheetCell: edge.output },
  }));
}
