import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableSql } from "@mayotray/sql";
import { loadSql, loadSqlWasm } from "@mayotray/sql/node";
import { expect, it } from "vitest";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

it("plans delivery only for the changed view after replaying a pinned SQL update", async () => {
  const sourceDoc = "orders";
  const storage = new MemoryStorage();
  const live = createDurableSql({ wasm: compileBuild(loadSqlWasm()), store: {
    storage, doc: sourceDoc, actor: "ops", authorize: () => true, requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx,
  } });
  await live.create({ requestId: "create" });
  await live.apply({ requestId: "seed", baseTx: "0", edits: [
    ...durableFixtures.sql.edits(),
    { op: "putTable", table: { name: "stock", columns: [{ name: "qty", type: "i64" }], rows: [] } },
    { op: "saveView", name: "supply", sql: "SELECT qty FROM stock" },
  ] });
  const start = await live.pin();
  const amount = { kind: "i64Decimal", value: "9007199254740995" };
  await live.apply({ requestId: "correct", baseTx: start.tx, edits: [
    { op: "upsert", table: "orders", row: { id: "o1", values: [amount] } },
  ] });
  const end = await live.pin();
  const before = storage.exportBytes();
  const { state, revision } = await live.reexecute(await live.slice(start.tx), { start, end });
  expect(revision).toEqual(await live.head());
  expect(storage.exportBytes()).toEqual(before);

  const { changes: [{ diff }] } = await live.changesSince({ tx: start.tx });
  const change = key => ({ element: { named: { namespace: "mayotray.sql", key } } });
  expect(diff.changedInputs).toContainEqual(change("row/orders/o1"));
  expect(diff.recomputedDependents).toEqual([change("view/sales")]);
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["sales", "supply"].map(id => ({
    id, enabled: true, mode: "push", transform: "",
    source: { doc: sourceDoc, ...change(`view/${id}`) },
    target: { doc: "report", element: { named: { namespace: "summary", key: id } } },
  }));
  const registry = link.add(link.init(), bindings);
  const { deliveries } = link.plan({ state: registry, sourceDoc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(delivery => delivery.link.id)).toEqual(["sales"]);
  const { rows } = live.kit.query({ state, sql: "SELECT cents FROM sales" });
  expect(link.validateScalar(rows[0][0])).toEqual(amount);
});

it("passes all six Link tags through SQL projection without treating error text as an error", () => {
  const kit = loadSql();
  const link = createLink({ wasm: loadLinkWasm() });
  const cells = [{ kind: "blank" }, { kind: "bool", value: false }, { kind: "text", value: "#N/A" },
    { kind: "errorCode", value: "#N/A" }, { kind: "i64Decimal", value: "-9223372036854775808" },
    { kind: "floatBits", value: "8000000000000000" }];
  const table = { name: "signals", columns: [{ name: "signal", type: "any" }],
    rows: cells.map((cell, i) => ({ id: String(i), values: [cell] })) };
  const { state } = kit.apply({ state: kit.init({ ctx }).state, baseTx: "0", ctx, edits: [{ op: "putTable", table }] });
  const { rows } = kit.query({ state, sql: "SELECT signal FROM signals" });
  expect(rows.map(([cell]) => link.validateScalar(cell))).toEqual(cells);
});
