import type { Addr, Cell, Snapshot } from "./codec.js";

const maxRow = 1_048_576;
const maxCol = 16_384;
const workLimit = 100_000;
const dynamic = new Set(["INDIRECT", "OFFSET", "LET", "LAMBDA"]);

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
};

function coord(input: string): { row: number; col: number } | undefined {
  const match = /^\$?([a-z]{1,3})\$?([1-9]\d{0,6})$/i.exec(input);
  if (!match) return;
  const col = [...match[1]!.toUpperCase()].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (col >= 1 && col <= maxCol && row >= 1 && row <= maxRow) return { row, col };
}

function columns(input: string): { c1: number; c2: number } | undefined {
  const match = /^\$?([a-z]{1,3}):\$?([a-z]{1,3})$/i.exec(input);
  if (!match) return;
  const c1 = [...match[1]!.toUpperCase()].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
  const c2 = [...match[2]!.toUpperCase()].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
  if (c1 >= 1 && c1 <= maxCol && c2 >= 1 && c2 <= maxCol) {
    return { c1: Math.min(c1, c2), c2: Math.max(c1, c2) };
  }
}

function rows(input: string): { r1: number; r2: number } | undefined {
  const match = /^\$?([1-9]\d{0,6}):\$?([1-9]\d{0,6})$/i.exec(input);
  if (!match) return;
  const r1 = Number(match[1]);
  const r2 = Number(match[2]);
  if (r1 >= 1 && r1 <= maxRow && r2 >= 1 && r2 <= maxRow) {
    return { r1: Math.min(r1, r2), r2: Math.max(r1, r2) };
  }
}

function nameOf(token: string) {
  return token.replace(/^'(.*)'$/s, "$1").replaceAll("''", "'").toUpperCase();
}

function sameAddr(a: Addr, b: Addr) {
  return a.sheetId === b.sheetId && a.row === b.row && a.col === b.col;
}

function asRange(ref: FormulaRef): FormulaRange {
  if ("r1" in ref) return ref;
  return { sheetId: ref.sheetId, r1: ref.row, c1: ref.col, r2: ref.row, c2: ref.col };
}

function compact(ref: FormulaRef): FormulaRef {
  const range = asRange(ref);
  if (range.r1 === range.r2 && range.c1 === range.c2) {
    return { sheetId: range.sheetId, row: range.r1, col: range.c1 };
  }
  return range;
}

function keyOf(ref: FormulaRef) {
  if ("r1" in ref) return `${ref.sheetId}:${ref.r1}:${ref.c1}:${ref.r2}:${ref.c2}`;
  return `${ref.sheetId}:${ref.row}:${ref.col}`;
}

function addrKey(addr: Addr) {
  return `${addr.sheetId}:${addr.row}:${addr.col}`;
}

export function inFormulaRef(ref: FormulaRef, addr: Addr) {
  const range = asRange(ref);
  return addr.sheetId === range.sheetId &&
    addr.row >= range.r1 && addr.row <= range.r2 &&
    addr.col >= range.c1 && addr.col <= range.c2;
}

function scanFormula(
  formula: string,
  cell: Cell,
  tabs: Map<string, number>,
  names: Map<string, string>,
  expanded: Set<string>,
  budget: { left: number },
): { refs: FormulaRef[]; uncertain: boolean } {
  const refs: FormulaRef[] = [];
  const pending = [formula];
  let uncertain = false;
  while (pending.length) {
    if (--budget.left < 0) break;
    const text = pending.pop()!;
    const token =
      /"(?:[^"]|"")*"|(?:('(?:[^']|'')+'|[\p{L}\d_.]+)!)?(\$?[\p{L}_][\p{L}\d_.$]*|\$?[1-9]\d{0,6})(?:\s*:\s*(\$?[a-z]{1,3}\$?[1-9]\d{0,6}|\$?[a-z]{1,3}|\$?[1-9]\d{0,6}))?/giu;
    for (const match of text.matchAll(token)) {
      if (!match[2]) continue;
      const word = match[2];
      if (/^\s*\(/.test(text.slice(match.index + match[0].length))) {
        if (dynamic.has(word.toUpperCase())) uncertain = true;
        continue;
      }
      if (!match[1] && names.has(word.toUpperCase())) {
        const name = word.toUpperCase();
        if (!expanded.has(name)) {
          expanded.add(name);
          pending.push(names.get(name)!);
        }
        continue;
      }
      const sheetId = match[1] ? tabs.get(nameOf(match[1])) : cell.sheetId;
      if (sheetId === undefined) continue;
      const span = match[3] === undefined ? word : `${word}:${match[3]}`;
      const a = coord(word);
      const b = match[3] ? coord(match[3]) : a;
      if (a && b) {
        refs.push(compact({
          sheetId, r1: Math.min(a.row, b.row), c1: Math.min(a.col, b.col),
          r2: Math.max(a.row, b.row), c2: Math.max(a.col, b.col),
        }));
        continue;
      }
      const cols = columns(span);
      if (cols) {
        refs.push({ sheetId, r1: 1, c1: cols.c1, r2: maxRow, c2: cols.c2 });
        continue;
      }
      const rowSpan = rows(span);
      if (rowSpan) {
        refs.push({ sheetId, r1: rowSpan.r1, c1: 1, r2: rowSpan.r2, c2: maxCol });
      }
    }
  }
  return { refs, uncertain };
}

export function formulaGraph(state: Snapshot): FormulaGraph {
  const tabs = new Map(state.sheets.map(sheet => [sheet.name.toUpperCase(), sheet.sheetId]));
  const names = new Map(state.names.map(name => [name.name.toUpperCase(), name.formula]));
  const edges: FormulaEdge[] = [];
  const uncertain: Addr[] = [];
  const seen = new Set<string>();
  const budget = { left: workLimit };
  for (const cell of state.cells) {
    if (cell.kind === "spill" && cell.anchor) {
      const input: FormulaRef = { sheetId: cell.anchor.sheetId, row: cell.anchor.row, col: cell.anchor.col };
      const key = `${addrKey(cell)}<-${keyOf(input)}`;
      if (!seen.has(key) && !sameAddr(cell, cell.anchor)) {
        seen.add(key);
        edges.push({ output: { sheetId: cell.sheetId, row: cell.row, col: cell.col }, input });
      }
      continue;
    }
    if (cell.kind !== "formula" || cell.input === null) continue;
    const output: Addr = { sheetId: cell.sheetId, row: cell.row, col: cell.col };
    const found = scanFormula(cell.input, cell, tabs, names, new Set(), budget);
    if (found.uncertain) uncertain.push(output);
    for (const input of found.refs) {
      if ("row" in input && sameAddr(output, input)) continue;
      const key = `${addrKey(output)}<-${keyOf(input)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ output, input });
    }
  }
  return { edges, uncertain };
}

export function formulaGraphWithoutCycles(state: Snapshot, cycles: readonly Addr[][]): FormulaGraph {
  const cyclic = new Set(cycles.flat().map(addrKey));
  const graph = formulaGraph(state);
  return {
    uncertain: graph.uncertain,
    edges: graph.edges.filter(edge => !cyclic.has(addrKey(edge.output))),
  };
}
