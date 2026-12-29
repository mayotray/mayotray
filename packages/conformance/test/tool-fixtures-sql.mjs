import { SqlError } from "@mayotray/sql";
import { loadSql } from "@mayotray/sql/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const select = "SELECT cents FROM sales";
const request = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, limit: 1, skip: 0, ...fields });
function page(tx, items, { limit, skip }) {
  const rows = items.slice(skip, skip + limit);
  return { tx, total: items.length, omitted: items.length - rows.length, rows };
}

let cached;
function setup() {
  if (cached) return cached;
  const kit = loadSql();
  const { state } = kit.apply({ state: kit.init({ ctx }).state, baseTx: "0", ctx, edits: [
    ...durableFixtures.sql.edits(),
    { op: "upsert", table: "orders", row: { id: "o2", values: [{ kind: "i64Decimal", value: "16" }] } },
  ] });
  return cached = { kit, state };
}

function audit(kit, state, input) {
  const findings = [];
  try {
    kit.validate({ state });
    if (input.sql !== undefined) kit.query({ state, sql: input.sql });
  } catch (error) {
    if (!(error instanceof SqlError)) throw error;
    findings.push({ code: error.code });
  }
  return { clean: !findings.length, ...page(state.tx, findings, input) };
}

function explain(fields) {
  const { kit, state } = setup();
  const input = request(state, fields);
  const sql = input.sql ?? state.sql_views.find(view => view.name === input.name).sql;
  const { tx, dependencies, steps } = kit.explain({ state, sql, params: input.params ?? [] });
  return { input, output: { tx, dependencies, steps: steps.slice(input.skip, input.skip + input.limit) } };
}

export const fixtures = {
  "mayotray.sql.inspect": () => {
    const { state } = setup();
    const input = request(state);
    const summary = kind => ({ name, columns, rows }) => ({ kind, name, columnCount: columns.length, rowCount: rows.length });
    const items = [...state.sql_tables.map(summary("table")), ...state.sql_views.map(summary("view"))];
    return [{ input, output: { tableCount: state.sql_tables.length, viewCount: state.sql_views.length,
      ...page(state.tx, items, input) } }];
  },
  "mayotray.sql.audit": () => {
    const { kit, state } = setup();
    return [select, "DELETE FROM sales"].map(sql => {
      const input = request(state, { sql });
      return { input, output: audit(kit, state, input) };
    });
  },
  "mayotray.sql.trace": () => [explain({ name: "sales" }), explain({ sql: select })],
  "mayotray.sql.impact": () => {
    const { state } = setup();
    const input = request(state, { name: "orders" });
    const rows = state.sql_views.filter(view => view.dependencies.includes(input.name)).map(({ name }) => ({ name }));
    return [{ input, output: page(state.tx, rows, input) }];
  },
  "mayotray.sql.preview": () => {
    const { kit, state } = setup();
    const edits = [{ op: "delete", table: "orders", id: "o2" }];
    const input = request(state, { ctx, edits, sql: select });
    const { state: next, diff } = kit.apply({ state, ctx, baseTx: state.tx, edits });
    return [{ input, output: { tx: next.tx, diff, audit: audit(kit, next, input) } }];
  },
  "mayotray.sql.query": () => {
    const { kit, state } = setup();
    return [{ sql: select, skip: 1 }, { sql: `${select} WHERE cents >= ?`, params: [{ kind: "i64Decimal", value: "1" }] }]
      .map(fields => {
        const input = request(state, fields);
        const { tx, columns, rows } = kit.query({ state, sql: input.sql, params: input.params ?? [] });
        return { input, output: { columns, ...page(tx, rows, input) } };
      });
  },
  "mayotray.sql.explain": () => [explain({ sql: select }), explain({ sql: "SELECT ?", params: [{ kind: "blank" }] })],
};
