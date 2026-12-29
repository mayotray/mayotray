import assert from "node:assert/strict";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, MemoryStorage, UseLog } from "@mayotray/host";
import { createDurableSql } from "@mayotray/sql";
import { loadSqlWasm } from "@mayotray/sql/node";

export async function sql(run, save) {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const host = createDurableSql({ wasm: compileBuild(loadSqlWasm()), store: {
    brain: createBrain({ wasm: loadBrainWasm() }), storage: new MemoryStorage(), doc: "orders", actor: "cli",
    requireBuild: true, authorize: () => true, sampleContext: () => ctx,
  } });
  const row = value => ({ id: "o/1", values: [{ kind: "i64Decimal", value }] });
  const original = row("9007199254740993");
  const sales = { op: "saveView", name: "sales", sql: "SELECT cents FROM orders" };
  const dashboard = { op: "saveView", name: "dashboard", sql: "SELECT cents FROM sales" };
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "seed", baseTx: "0", edits: [
    { op: "putTable", table: { name: "orders", columns: [{ name: "cents", type: "i64" }], rows: [original] } },
    sales, dashboard,
  ] });
  const { state } = await host.snapshot();
  const start = await host.pin();
  const file = save("snapshot.json", state);
  const inspected = run(["inspect", file, "--kind", "sql", "--skip", "1", "--limit", "1"], "");
  assert.equal(inspected.digest, start.stateDigest);
  assert.deepEqual(inspected.counts, { tables: 1, views: 2, rows: 1, materializedRows: 2, total: 3 });
  assert.deepEqual(inspected.items, [{ view: "dashboard", rows: 1, columns: 1 }]);
  assert.equal(inspected.omitted, 2);
  const query = { sql: "SELECT cents FROM dashboard" };
  const flags = ["--query", canonical(query)];
  const audit = run(["audit", "-", ...flags], state);
  assert.deepEqual(audit.header, ["cents"]);
  assert.deepEqual(audit.items, [{ fields: original.values }]);
  const stale = structuredClone(state);
  stale.sql_views[0].rows = [];
  run(["audit", "-"], stale, 2);
  const bad = ["--query", canonical({ sql: "DELETE FROM orders" })];
  assert.equal(run(["audit", "-", ...bad], state, 2).summary, "InvalidQuery");
  run(["audit", "-", "--query", canonical({ ...query, extra: true })], state, 1);
  for (const [target, sql] of [["sales", sales.sql], [canonical(query), query.sql]]) {
    const { dependencies, steps } = host.kit.explain({ state, sql });
    assert.deepEqual(run(["trace", "-", "--target", target], state).items,
      [{ dependencies }, ...steps.map(step => ({ step }))]);
  }
  const effects = run(["impact", "-", "--target", "orders"], state);
  assert.deepEqual(effects.items.map(item => item.view), ["dashboard", "sales"]);
  assert.deepEqual(run(["impact", "-", "--target", "sales"], state).items, [{ view: "dashboard", dependencies: ["sales"] }]);
  run(["impact", "-", "--target", "missing"], state, 2);
  run(["trace", "-", "--target", "sales", ...flags], state, 1);

  const edit = { op: "upsert", table: "orders", row: row("12") };
  const preview = ["preview", file, "--set", canonical(edit)];
  const report = run([...preview, ...flags], "");
  assert.equal(report.digest, start.stateDigest);
  assert.deepEqual(report.audit.items, [{ fields: edit.row.values }]);
  assert.equal(run([...preview, ...bad], "", 2).audit.summary, "InvalidQuery");
  const receipt = await host.apply({ requestId: "edit", baseTx: "1", edits: [edit] });
  const end = await host.pin();
  assert.deepEqual(report.diff, JSON.parse(receipt).value.changes);
  assert.equal(report.audit.digest, end.stateDigest);
  const slice = await host.slice(start.tx);
  const pins = ["--pins", save("pins.json", { start, end })];
  assert.deepEqual(run(["log", "-", ...pins], slice).items.map(item => item.header.tx), ["1", "2"]);
  assert.deepEqual(run(["diff", "-", "1..2", ...pins], slice).items, slice.tail[0].patch);
  assert.equal(run(["replay", "-", ...pins], slice).items[0].grade, "re-execute");
  assert.equal(run(["replay", "-", "--restore", ...pins], slice).items[0].grade, "restore");
  assert.equal(run(["verify", "-", ...pins], slice).digest, end.stateDigest);
  assert.deepEqual(run(["audit", "-", "--at", "1", ...flags, ...pins], slice), audit);
  assert.deepEqual(run(["preview", "-", "--at", "1", ...pins, "--set", canonical(edit), ...flags], slice), report);
  const published = await new UseLog().publish({ report: "sales", inputPins: [end] },
    () => ({ output: report.audit.items, builds: [end.buildDigest], checks: {} }));
  const evidence = { uses: [published] };
  const lineage = run(["lineage", "-", "--target", published.id], evidence);
  assert.deepEqual(lineage.items.find(item => item.kind === "input").pin, end);
}
