import { createTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createPolicy } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { expect, it } from "vitest";
import { durableFixtures } from "./durable-fixtures.mjs";

it("identifies exactly which open quotes need a VP after a policy edit, without rounding cents", () => {
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const table = createTable({ wasm: loadTableWasm() });
  const amounts = ["9007199254740992", "9007199254740993"];
  const { state: sales } = table.apply({ ...table.init({ ctx }), ctx, baseTx: "0", edits: [
    { op: "createTable", name: "quotes", columns: [
      { name: "amount_cents", kind: ["int64"], required: true },
      { name: "stage", kind: ["text"], required: true },
    ] },
    ...amounts.map((amount, i) => ({ op: "insertRow", table: "quotes", id: `quote-${i}`,
      values: { amount_cents: ["int64", amount], stage: ["text", "open"] } })),
  ] });
  const { rows } = table.query({ state: sales, table: "quotes", spec: {
    filter: ["eq", "stage", ["text", "open"]], select: ["amount_cents"],
  } });
  const policy = createPolicy({ wasm: loadPolicyWasm() });
  const initial = durableFixtures.policy.edits();
  initial[0].vocabulary.attributes = [{ name: "amount_cents", type: "i64" }];
  const { state } = policy.apply({ ...policy.init({ ctx }), ctx, baseTx: "0", edits: initial });
  const permit = initial[1].rule;
  const requests = rows.map(({ cells: [{ column, value: [type, value] }] }) => {
    expect(type).toBe("int64");
    return { principal: permit.principalMatch, action: permit.actionMatch, resource: permit.resourceMatch,
      context: [{ name: column, value: { kind: "i64Decimal", value } }] };
  });
  const obligations = [{ kind: "approval", role: "org.Role::VP_Sales", quorum: 1 }];
  const edits = [{ op: "putRule", rule: { ...permit, id: "large", effect: "require_approval", obligations,
    when: [{ attribute: "amount_cents", op: "gt", value: { kind: "i64Decimal", value: amounts[0] } }],
  } }];
  const { flips } = policy.impact({ state, ctx, edits, requests });
  expect(flips.map(({ index, before, after }) => [rows[index].id, before, after]))
    .toEqual([["quote-1", "allow", "require_approval"]]);
  const { state: next } = policy.apply({ state, ctx, edits, baseTx: state.tx });
  expect(policy.trace({ state: next, request: requests[flips[0].index] }).obligations).toEqual(obligations);
});
