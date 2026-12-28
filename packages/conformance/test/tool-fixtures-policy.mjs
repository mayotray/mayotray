import assert from "node:assert/strict";
import { createPolicy, PolicyError } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const initial = durableFixtures.policy.edits();
const permit = initial[1].rule;
const approval = { op: "putRule", rule: {
  ...permit, id: "review", effect: "require_approval", priority: 1,
  when: [{ attribute: "sheet_margin", op: "lt", value: { kind: "i64Decimal", value: "1000" } }],
  obligations: [{ kind: "approval", role: "org.Role::VP_Sales", quorum: 1 }],
} };
const invalid = { op: "putRule", rule: { ...permit, id: "typo", principalMatch: "org.Role::VP_Sale" } };
const handle = { kind: "secret_ref", key: "signing", scope: "quotes" };
const quote = (value, resource = permit.resourceMatch) => ({
  principal: permit.principalMatch, action: permit.actionMatch, resource, context: [{ name: "sheet_margin", value }],
});
const low = quote({ kind: "i64Decimal", value: "999" });
const high = quote({ kind: "i64Decimal", value: "9007199254740993" });
const requests = [high, low];
const inputFor = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, limit: 16, skip: 0, ...fields });
function page(items, { limit, skip }, name) {
  const rows = items.slice(skip, skip + limit);
  return { [name]: rows, total: items.length, omitted: items.length - rows.length };
}
const audit = ({ tx, findings }, input) => ({ tx, clean: findings.length === 0, ...page(findings, input, "findings") });

function setup() {
  const sdk = createPolicy({ wasm: loadPolicyWasm() });
  const { state: genesis } = sdk.init({ ctx });
  const { state } = sdk.apply({ state: genesis, ctx, baseTx: genesis.tx, edits: initial });
  return { sdk, genesis, state };
}

export const fixtures = {
  "mayotray.policy.inspect": () => {
    const { sdk, genesis, state } = setup();
    return [genesis, state].map(snapshot => {
      const input = inputFor(snapshot, { limit: 1 });
      const { enums, ...summary } = sdk.inspect({ state: snapshot });
      return { input, output: { ...summary, ...page(enums, input, "enums") } };
    });
  },
  "mayotray.policy.audit": () => {
    const { sdk, state } = setup();
    const block = { op: "putRule", rule: { ...permit, id: "block", effect: "forbid", principalMatch: "*" } };
    const { state: shadowed } = sdk.apply({ state, ctx, baseTx: state.tx, edits: [block] });
    return [state, shadowed].map(snapshot => {
      const input = inputFor(snapshot);
      return { input, output: audit(sdk.audit({ state: snapshot }), input) };
    });
  },
  "mayotray.policy.trace": () => {
    const { sdk, state } = setup();
    const block = { op: "putRule", rule: { ...permit, id: "block", effect: "forbid", resourceMatch: handle } };
    const { state: reviewed } = sdk.apply({ state, ctx, baseTx: state.tx, edits: [approval, block] });
    return [
      [low, "RequireApproval"], [high, "Permit"], [quote(low.context[0].value, handle), "Forbid"],
      [quote({ kind: "errorCode", value: "#DIV/0!" }), "ErroredInput"],
    ].map(([request, reason]) => {
      const input = inputFor(reviewed, { request });
      const { steps, ...proof } = sdk.trace({ state: reviewed, request });
      assert.equal(proof.reason, reason);
      return { input, output: { ...proof, ...page(steps, input, "steps") } };
    });
  },
  "mayotray.policy.impact": () => {
    const { sdk, state } = setup();
    return [[approval], [invalid]].map(edits => {
      const args = { ctx, edits, requests };
      const input = inputFor(state, args);
      try {
        const { tx, flips } = sdk.impact({ state, ...args });
        assert.deepEqual(flips, [{ index: 1, before: "allow", after: "require_approval" }]);
        return { input, output: { tx, ...page(flips, input, "flips") } };
      } catch (error) {
        if (edits[0] !== invalid || !(error instanceof PolicyError)) throw error;
        assert.equal(error.code, "UnknownEnumMember");
        return { input, output: { tx: state.tx, refusal: { code: error.code, details: error.details } } };
      }
    });
  },
  "mayotray.policy.preview": () => {
    const { sdk, genesis, state } = setup();
    return [
      [genesis, { edits: initial }],
      [state, { edits: [approval], requests }],
      [state, { edits: [{ op: "removeRule", id: permit.id }], requests }],
      [state, { edits: [invalid], requests }],
    ].map(([snapshot, args]) => {
      const input = inputFor(snapshot, { ctx, ...args });
      const result = sdk.preview({ state: snapshot, ctx, ...args });
      return { input, output: { ...result, tx: result.diff.tx, audit: audit(result.audit, input) } };
    });
  },
};
