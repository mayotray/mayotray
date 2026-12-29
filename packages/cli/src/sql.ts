import { createSql, sqlWasmUrl, type Edit, type Snapshot } from "@mayotray/sql";
import { context, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report } from "./contract.js";

function statement(raw: string) {
  const query = json(raw);
  requireInput(Object.keys(query).length === 1 && typeof query.sql === "string", "Expected {sql: string}");
  return query.sql;
}

function dependents(state: Snapshot, target: string) {
  requireDomain(state.sql_tables.some(t => t.name === target) || state.sql_views.some(v => v.name === target),
    "Unknown table or view");
  const readers = new Map<string, string[]>();
  for (const view of state.sql_views) {
    for (const source of view.dependencies) {
      if (!readers.has(source)) readers.set(source, []);
      readers.get(source)!.push(view.name);
    }
  }
  const reached = new Set([target]);
  for (const source of reached) {
    for (const next of readers.get(source) ?? []) reached.add(next);
  }
  return state.sql_views.filter(view => reached.has(view.name) && view.name !== target)
    .map(({ name, dependencies }) => ({ view: name, dependencies }));
}

export function sql(state: Snapshot, args: Options): Report {
  const kit = createSql({ wasm: wasm(sqlWasmUrl) });
  const query = args.query === undefined ? undefined : statement(args.query);
  function audit(state: Snapshot): Report {
    kit.validate({ state });
    const tables = state.sql_tables.map(({ name, columns, rows }) => ({ table: name, columns: columns.length, rows: rows.length }));
    const views = state.sql_views.map(({ name, columns, rows }) => ({ view: name, columns: columns.length, rows: rows.length }));
    const counts = { tables: tables.length, views: views.length, rows: tables.reduce((n, table) => n + table.rows, 0),
      materializedRows: views.reduce((n, view) => n + view.rows, 0) };
    const base = { summary: `sql · tx ${state.tx}`, digest: digest(state), counts };
    if (query === undefined) return { ...base, items: [...tables, ...views] };
    const { columns, rows } = kit.query({ state, sql: query });
    return { ...base, header: columns, items: rows.map(fields => ({ fields })), counts: { ...counts, returned: rows.length } };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  kit.validate({ state });
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context,
      edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const target = args.target!;
  if (args.verb === "impact") {
    return { summary: `sql · views depending on ${target}`, digest: digest(state), items: dependents(state, target) };
  }
  const sql = target.trimStart().startsWith("{") ? statement(target) : state.sql_views.find(v => v.name === target)?.sql;
  requireDomain(sql !== undefined, "Unknown view");
  const { dependencies, steps } = kit.explain({ state, sql });
  return { summary: "sql · query plan", digest: digest(state), items: [{ dependencies }, ...steps.map(step => ({ step }))] };
}
