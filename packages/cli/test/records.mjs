import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical } from "@mayotray/host";
import { createTable, int64 } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { addRule, assertFact, createFacts, entity, fact, negative, pattern, positive, variable } from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";
import { createSearch } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const hash = state => createHash("sha256").update(canonical(state)).digest("hex");
const seed = (kit, edits) => kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits }).state;

export async function records(run, save) {
  function preview(kit, state, edit) {
    const path = save(`${state.engine.split("/")[0]}.json`, state);
    const expected = kit.apply({ state, ctx, baseTx: state.tx, edits: [edit] });
    const result = run(["preview", path, "--set", canonical(edit)], "");
    assert.equal(readFileSync(path, "utf8"), canonical(state));
    assert.equal(result.digest, hash(state));
    assert.deepEqual(result.diff, expected.diff);
    assert.equal(result.audit.digest, hash(expected.state));
    return result.audit;
  }

  {
    const kit = createReconcile({ wasm: loadReconcileWasm() });
    const item = (side, id, amountMinor) => ({ side, id, amountMinor, currency: "USD", dateMs: "1" });
    const state = seed(kit, [{ op: "addItems", items: [
      item("left", "wire", "15000"), item("right", "A", "10000"), item("right", "B", "8000"), item("right", "CM", "-3000"),
    ] }]);
    const edit = { op: "autoMatch", rules: [{ id: "credit", kind: "subset_sum_1_to_n", allowMixedSign: true }] };
    assert.equal(preview(kit, state, edit).counts.open, 0);
    const bank = seed(kit, [{ op: "addItems", items: [
      item("left", "deposit", "10000"), item("left", "nsf", "-10000"),
    ] }]);
    const group = { id: "return", sameSideCancellation: true, rightAllocations: [], variances: [],
      leftAllocations: bank.items.map(({ item }) => ({ itemId: item.id, amountMinor: item.amountMinor })) };
    const clear = { op: "clear", group };
    assert.equal(preview(kit, bank, clear).counts.open, 0);
    const cleared = kit.clear({ state: bank, ctx, baseTx: bank.tx, group }).state;
    assert.deepEqual(run(["trace", "-", "--target", "nsf"], cleared).items, cleared.events);
    assert.deepEqual(run(["impact", "-", "--target", "deposit"], cleared).items, cleared.items);
  }

  {
    const kit = createTable(loadTableWasm());
    const table = "orders", id = "o1";
    const aggregate = { aggregates: [{ name: "total", op: "sum", column: "cents" }] };
    const state = seed(kit, [
      { op: "createTable", name: table, columns: [{ name: "cents", kind: ["int64"], required: true }] },
      { op: "insertRow", table, id, values: { cents: int64(9007199254740993n) } },
      { op: "defineView", table, view: { name: "sales", ...aggregate } },
    ]);
    assert.equal(run(["inspect", "-"], state).counts.views, 1);
    assert.equal(run(["audit", "-"], state).counts.rows, 1);
    const target = canonical({ table, id });
    const row = run(["trace", "-", "--target", target], state).items[0];
    assert.deepEqual(row.row, state.tables[0].rows[0]);
    assert.deepEqual(row.columns, state.tables[0].columns);
    const view = run(["trace", "-", "--target", canonical({ table, view: "sales" })], state).items[0];
    assert.deepEqual(view.view, state.tables[0].views[0]);
    const column = canonical({ table, column: "cents" });
    assert.equal(run(["impact", "-", "--target", column], state).items[0].view, "sales");
    const edit = { op: "updateRow", table, id, patch: { cents: int64(42) } };
    const changes = run(["impact", "-", "--target", target, "--set", canonical(edit), "--query", canonical(aggregate)], state);
    const group = changes.items.find(item => item.kind === "queryGroup");
    assert.deepEqual(group.before.values, [int64(9007199254740993n)]);
    assert.deepEqual(group.after.values, [int64(42)]);
    run(["impact", "-", "--target", target, "--query", canonical(aggregate)], state, 1);
    assert.equal(preview(kit, state, edit).counts.rows, 1);
    const invalid = { ...edit, patch: { cents: null } };
    assert.equal(run(["preview", "-", "--set", canonical(invalid)], state, 2).summary, "RequiredViolation");
  }

  {
    const kit = createFacts(loadFactsWasm());
    const alice = entity("alice"), x = variable("X");
    const state = seed(kit, [
      assertFact(fact("member", alice)),
      addRule({ id: "screen", head: pattern("eligible", x),
        body: [positive(pattern("member", x)), negative(pattern("blocked", x))] }),
    ]);
    assert.equal(run(["inspect", "-"], state).counts.assertions, 1);
    assert.equal(run(["audit", "-"], state).counts.derived, 1);
    const eligible = fact("eligible", alice);
    const result = run(["trace", "-", "--target", canonical(eligible)], state);
    assert.deepEqual(result.items, [kit.explain({ state, fact: eligible })]);
    const edit = assertFact(fact("blocked", alice));
    const target = canonical(edit.fact);
    assert.equal(run(["impact", "-", "--target", target], state).items[0].ruleId, "screen");
    const impact = run(["impact", "-", "--target", target, "--set", canonical(edit)], state);
    assert.deepEqual(impact.items.find(item => item.kind === "changedDerived"),
      { kind: "changedDerived", change: "removed", value: eligible });
    const remove = { op: "removeRule", id: "screen" };
    const rule = run(["impact", "-", "--target", "screen", "--set", canonical(remove)], state);
    assert.deepEqual(rule.items.find(item => item.kind === "changedDerived").value, eligible);
    assert.equal(preview(kit, state, edit).counts.derived, 0);
    const invalid = assertFact(fact("member", alice, true));
    assert.equal(run(["preview", "-", "--set", canonical(invalid)], state, 2).summary, "ArityMismatch");
  }

  {
    const kit = createSearch({ wasm: loadSearchWasm() });
    const upsert = id => ({ op: "upsert", document: { id, title: "Bearing", body: "", tags: "",
      facets: [{ name: "category", value: { kind: "keyword", value: "Parts" } }] } });
    const state = seed(kit, [upsert("a"), upsert("b")]);
    const query = { text: "bear", mode: "prefix", facets: ["category"], limit: 1 };
    const flag = ["--query", canonical(query)];
    assert.equal(run(["inspect", "-"], state).counts.documents, 2);
    assert.equal(run(["audit", "-", ...flag], state).counts.matches, 2);
    const trace = run(["trace", "-", "--target", "a", ...flag], state);
    assert.deepEqual(trace.items[0].hit, kit.query({ state, query }).hits[0]);
    const outside = run(["trace", "-", "--target", "b", ...flag], state);
    assert.equal(outside.items[0].hit, null);
    assert.match(outside.summary, /not present in result window/);
    const edit = { op: "delete", id: "a" };
    const impact = run(["impact", "-", "--target", "a", ...flag, "--set", canonical(edit)], state);
    assert.equal(impact.items.find(item => item.kind === "hit").after.id, "b");
    assert.equal(impact.items.find(item => item.kind === "bucket").after.count, 1);
    const config = { op: "configure", config: { weights: { title: 1, body: 1, tags: 1 }, stopWords: [] } };
    const scores = run(["impact", "-", "--target", "config", ...flag, "--set", canonical(config)], state);
    assert.ok(scores.items[0].before.score > scores.items[0].after.score);
    run(["impact", "-", "--target", "b", ...flag, "--set", canonical(edit)], state, 1);
    assert.equal(preview(kit, state, edit).counts.documents, 1);
    const invalid = { ...state, search_documents: [...state.search_documents].reverse() };
    assert.equal(run(["audit", "-"], invalid, 2).summary, "InvalidRequest");
  }
}
