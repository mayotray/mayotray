import { canonical } from "@mayotray/host";
import {
  createTable, int64, type CellValue, type Edit, type MutationDiff, type Snapshot, type TableClient, type ViewInput,
} from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { type Scenario, type Move, same, ctx } from "./oracle.js";

const name = "items";
const schema: Edit = {
  op: "createTable", name, columns: [
    { name: "note", kind: ["text"] }, { name: "amount", kind: ["int64"] }, { name: "group", kind: ["text"] },
  ],
};

function listing(b: number, c: number): ViewInput {
  return {
    name: "listed",
    filter: b % 4 === 0 ? null : ["gte", "amount", int64(b % 11 - 5)],
    sort: [{ column: "amount", direction: b % 2 ? "desc" : "asc", nulls: c % 2 ? "first" : "last" }],
    select: c % 2 ? ["amount", "note"] : [],
    limit: c % 3 ? 1 + c % 5 : null,
    offset: c % 2,
  };
}

function grouped(b: number, c: number): ViewInput {
  return {
    name: "grouped",
    filter: b % 2 ? ["isNotNull", "note"] : null,
    groupBy: c % 2 ? ["group"] : [],
    aggregates: [
      { name: "rows", op: "count" },
      { name: "valued", op: "count", column: "amount" },
      { name: "total", op: "sum", column: "amount" },
      { name: "low", op: "min", column: "amount" },
      { name: "high", op: "max", column: "amount" },
      { name: "mean", op: "avg", column: "amount" },
    ],
    sort: [{ column: "total", direction: "desc" }],
  };
}

type Values = Readonly<Record<"amount" | "group" | "note", CellValue | null>>;

function values(b: number, c: number): Values {
  return {
    amount: b % 5 ? int64(b - 128) : null,
    group: ["text", `g${c % 3}`],
    note: c % 3 ? ["text", `memo ${c % 7}`] : null,
  };
}

function rebuild(engine: TableClient, rows: ReadonlyMap<string, Values>, views: ReadonlyMap<string, ViewInput>): Snapshot {
  const state = engine.init({ ctx }).state;
  const edits: Edit[] = [schema];
  for (const [id, values] of rows) edits.push({ op: "insertRow", table: name, id, values });
  for (const view of views.values()) edits.push({ op: "defineView", table: name, view });
  return engine.apply({ state, baseTx: state.tx, ctx, edits }).state;
}

function changes<T>(oldValues: readonly T[], newValues: readonly T[], keyOf: (value: T) => string) {
  const oldEntries = new Map(oldValues.map(value => [keyOf(value), value]));
  const newEntries = new Map(newValues.map(value => [keyOf(value), value]));
  return [...new Set([...oldEntries.keys(), ...newEntries.keys()])].sort().flatMap(key => {
    const before = oldEntries.get(key) ?? null;
    const after = newEntries.get(key) ?? null;
    return canonical(before) === canonical(after) ? [] : [{ key, before, after }];
  });
}

function difference(before: Snapshot, after: Snapshot): MutationDiff {
  const oldTable = before.tables[0]!;
  const newTable = after.tables[0]!;
  return {
    v: 1, baseTx: before.tx, tx: after.tx,
    rows: changes(oldTable.rows, newTable.rows, row => row.id)
      .map(({ key, ...sides }) => ({ table: name, id: key, ...sides })),
    views: changes(oldTable.views, newTable.views, view => view.name)
      .map(({ key, ...sides }) => ({ table: name, name: key, ...sides })),
    schemas: canonical(oldTable.columns) === canonical(newTable.columns) ? [] :
      [{ table: name, before: oldTable.columns, after: newTable.columns }],
  };
}

export const table: Scenario = {
  start(plant) {
    const compiled = new WebAssembly.Module(loadTableWasm());
    const live = createTable(compiled);
    const rows = new Map<string, Values>();
    const views = new Map([["listed", listing(0, 0)]]);
    const reportedRows = new Set<string>();
    let state = rebuild(live, rows, views);
    let priorCold: Snapshot | undefined;

    return ([op, a, b, c]: Move) => {
      const cold = createTable(structuredClone(compiled));
      const before = priorCold ?? rebuild(cold, rows, views);
      const id = `r${a % 8}`;
      const edits: Edit[] = [];
      const put = (id: string, next: Values, patch: Partial<Values> = next) => {
        edits.push(rows.has(id) ? { op: "updateRow", table: name, id, patch } :
          { op: "insertRow", table: name, id, values: next });
        rows.set(id, next);
      };
      const writeView = (view: ViewInput) => {
        if (views.has(view.name)) edits.push({ op: "dropView", table: name, name: view.name });
        views.set(view.name, view);
        edits.push({ op: "defineView", table: name, view });
      };

      switch (op % 8) {
        case 0:
        case 1:
          put(id, values(b, c));
          break;
        case 2: {
          const next = values(b, c);
          const { amount, note } = next;
          const old = rows.get(id);
          put(id, old ? { ...old, amount, note } : next, { amount, note });
          break;
        }
        case 3:
          if (rows.delete(id)) edits.push({ op: "deleteRow", table: name, id });
          break;
        case 4:
          writeView(listing(b, c));
          break;
        case 5:
          if (b % 2 && views.delete("grouped")) edits.push({ op: "dropView", table: name, name: "grouped" });
          else writeView(grouped(b, c));
          break;
        case 6:
          put(id, values(b, c));
          put(`r${(a + 7) % 8}`, values(c, b));
          break;
      }

      const expected = { ...rebuild(cold, rows, views), tx: edits.length ? String(BigInt(before.tx) + 1n) : before.tx };
      if (edits.length) {
        const result = live.apply({ state, baseTx: state.tx, ctx, edits });
        state = result.state;
        const coldDiff = difference(before, expected);
        const { rows: dirty, ...otherDiff } = result.diff;
        const { rows: coldDirty, ...coldOtherDiff } = coldDiff;
        const liveDirty = plant ? dirty.filter(({ id }) => {
          if (reportedRows.has(id)) return false;
          reportedRows.add(id);
          return true;
        }) : dirty;
        same("table.dirtyRows", liveDirty, coldDirty);
        same("table.diff", otherDiff, coldOtherDiff);
      }
      same("table.snapshot", state, expected);
      priorCold = expected;

      for (const view of views.values()) {
        same(`table.queryView.${view.name}`, live.queryView({ state, table: name, name: view.name }),
          cold.queryView({ state: expected, table: name, name: view.name }));
      }
      const spec = grouped(b, c);
      same("table.aggregates", live.query({ state, table: name, spec }), cold.query({ state: expected, table: name, spec }));
    };
  },
};
