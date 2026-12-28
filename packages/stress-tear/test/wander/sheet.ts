import { createSheetKit, type Change, type Edit, type Snapshot, type Value } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { canonical } from "@mayotray/host";
import { ctx, same, type Move, type Scenario } from "./oracle.js";

const addr = (row: number, col: number) => ({ sheetId: 1, row, col });
const grid = { ...addr(1, 1), height: 2, width: 4 };
const addresses = Array.from({ length: 8 }, (_, i) => addr(1 + (i >> 2), 1 + (i % 4)));
const put = (index: number, input: string): Edit & { op: "set" } =>
  ({ op: "set", ...addresses[index]!, input });
const column = (n: number) => "ABCD"[n % 4]!;
const ref = (index: number) => `${column(index)}${1 + (index >> 2)}`;

function edits([op, a, b, c]: Move) {
  switch (op % 10) {
    case 0: return [put(0, String(1 + a % 20))];
    case 1: {
      const index = 1 + a % 7;
      return [put(index, `=${ref(b % index)}+${1 + c % 7}`)];
    }
    case 2: return [put(a % 8, "")];
    case 3: {
      const index = 2 + a % 6;
      return [put(index, `=${ref(b % index)}+${ref(c % index)}`)];
    }
    case 4: return [put(0, "=1/0")];
    case 5: return [put(0, `=${1 + a % 12}/2`)];
    case 6: return [put(0, "=B1+1"), put(1, "=A1+1")];
    case 7: return [put(0, "2")];
    case 8: return [put(7, a % 2 ? "=SUM(A1:D1)" : "=A1*2")];
    default: return [put(4 + a % 4, `=IF(A1,${column(b)}1,${column(c)}1)`)];
  }
}

function formulaHash(input: string): string | null {
  if (!input.startsWith("=")) return null;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(input)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function cellAt(state: Snapshot, row: number, col: number) {
  return state.cells.find(cell => cell.row === row && cell.col === col);
}

export const sheet: Scenario = {
  start(plant) {
    const compiled = new WebAssembly.Module(loadSheetWasm("tier0_calc"));
    const warm = createSheetKit(compiled);
    let state = warm.init({ ctx, names: [] }).state;
    let previous = state;
    const authored = new Map<number, string>();
    return move => {
      const batch = edits(move);
      const exceptional = authored.get(0) === "=B1+1" || authored.get(7) === "=SUM(A1:D1)";
      if (authored.get(0) === "=B1+1" && !batch.some(edit => edit.row === 1 && edit.col === 1)) {
        batch.unshift(put(0, "2"));
      }
      if (authored.get(7) === "=SUM(A1:D1)" && !batch.some(edit => edit.row === 2 && edit.col === 4)) {
        batch.unshift(put(7, ""));
      }
      const touched = new Set<number>();
      for (const { row, col, input } of batch) {
        const index = (row - 1) * 4 + col - 1;
        touched.add(index);
        if (input === "") authored.delete(index);
        else authored.set(index, input);
      }

      const cold = createSheetKit(structuredClone(compiled));
      const target: Snapshot = {
        ...previous, cells: addresses.flatMap((address, i) => {
          const input = authored.get(i);
          return input === undefined ? [] : [{
            ...address, input, kind: input.startsWith("=") ? "formula" : "literal",
            value: ["blank"], anchor: null,
          }];
        }),
        spills: [],
      };
      const rebuilt = cold.transition({ state: previous, baseTx: previous.tx, ctx, target }).state;
      const live = warm.apply({ state, baseTx: state.tx, ctx, edits: batch });
      state = live.state;
      if (plant && !exceptional && authored.get(0) !== "=B1+1" && authored.get(7) !== "=SUM(A1:D1)") {
        const missed = live.diff.recomputedDependents.find(({ row, col }) =>
          cellAt(state, row, col)?.kind === "formula" && cellAt(previous, row, col)?.kind === "formula");
        if (missed) state = {
          ...state, cells: state.cells.map(cell => cell.row === missed.row && cell.col === missed.col
            ? { ...cell, value: missed.before } : cell),
        };
      }

      same("sheet values and errors", warm.read({ ...grid, state }), cold.read({ ...grid, state: rebuilt }));
      same("sheet cycles", warm.integrity({ state }), cold.integrity({ state: rebuilt }));
      same("sheet canonical snapshot", canonical(state), canonical(rebuilt));
      const changedInputs: Change[] = [];
      const recomputedDependents: Change[] = [];
      const blank: Value = ["blank"];
      for (const [i, address] of addresses.entries()) {
        const { row, col } = address;
        const before = cellAt(previous, row, col)?.value ?? blank;
        const after = cellAt(rebuilt, row, col)?.value ?? blank;
        const change = { ...address, before, after, formulaHash: formulaHash(authored.get(i) ?? "") };
        if (touched.has(i)) changedInputs.push(change);
        else if (canonical(before) !== canonical(after)) recomputedDependents.push(change);
      }
      same("sheet dirty diff", live.diff, {
        v: 1, baseTx: previous.tx, tx: rebuilt.tx, changedInputs, recomputedDependents,
        sheetsBefore: previous.sheets, sheetsAfter: rebuilt.sheets,
        namesBefore: previous.names, namesAfter: rebuilt.names,
      });
      previous = rebuilt;
    };
  },
};
