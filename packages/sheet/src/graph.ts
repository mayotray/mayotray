import type { Addr } from "./codec.js";

export type FormulaCell = Addr;
export type FormulaRange = { sheetId: number; r1: number; c1: number; r2: number; c2: number };
export type FormulaRef = FormulaCell | FormulaRange;

export type FormulaEdge = {
  output: Addr;
  input: FormulaRef;
};

export type FormulaGraph = {
  edges: FormulaEdge[];
  uncertain: Addr[];
  incomplete: boolean;
  cycles: Addr[][];
};

export function inFormulaRef(ref: FormulaRef, addr: Addr) {
  if (addr.sheetId !== ref.sheetId) return false;
  if ("row" in ref) return addr.row === ref.row && addr.col === ref.col;
  return addr.row >= ref.r1 && addr.row <= ref.r2 && addr.col >= ref.c1 && addr.col <= ref.c2;
}
