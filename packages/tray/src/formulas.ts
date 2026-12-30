import type { Dependency } from "@mayotray/link";
import type { Addr, Snapshot } from "@mayotray/sheet";
import type { Doc } from "@mayotray/host";
import { parseColumn } from "./endpoints.js";

const cellRef = /(?:(?:'([^']+)'|([A-Za-z_][\w.]*))!)?\$?([A-Z]{1,3})\$?([1-9]\d{0,6})/gi;

function stripStrings(formula: string): string {
  return formula.replace(/"(?:[^"]|"")*"/g, '""');
}

function sheetsByName(state: Snapshot): Map<string, number> {
  return new Map(state.sheets.map(sheet => [sheet.name.toUpperCase(), sheet.sheetId]));
}

function addrAt(state: Snapshot, sheet: string | undefined, col: string, row: string, fallback: number): Addr | undefined {
  const sheetId = sheet === undefined ? fallback : sheetsByName(state).get(sheet.toUpperCase());
  if (sheetId === undefined) return undefined;
  const rowN = Number(row);
  if (rowN > 1_048_576) return undefined;
  try {
    return { sheetId, row: rowN, col: parseColumn(col) };
  } catch {
    return undefined;
  }
}

export function formulaDependencies(doc: Doc, state: Snapshot): Dependency[] {
  const deps: Dependency[] = [];
  for (const cell of state.cells) {
    if (cell.kind !== "formula" || cell.input === null || !cell.input.startsWith("=")) continue;
    const text = stripStrings(cell.input);
    const output = { sheetCell: { sheetId: cell.sheetId, row: cell.row, col: cell.col } };
    const seen = new Set<string>();
    for (const match of text.matchAll(cellRef)) {
      const input = addrAt(state, match[1] ?? match[2], match[3]!, match[4]!, cell.sheetId);
      if (!input) continue;
      const key = `${input.sheetId}:${input.row}:${input.col}`;
      if (seen.has(key) || key === `${cell.sheetId}:${cell.row}:${cell.col}`) continue;
      seen.add(key);
      deps.push({ doc, input: { sheetCell: input }, output });
    }
  }
  return deps;
}
