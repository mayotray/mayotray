import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createDurablePolicy, createPolicy } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const hash = data => createHash("sha256").update(canonical(data)).digest("hex");
export const setVocabulary = { op: "setVocabulary", vocabulary: {
  principal: "org.Role", action: "sales.Action", resource: "sales.Resource",
  enums: [
    { name: "sales.Action", members: ["approve_quote"] },
    { name: "sales.Resource", members: ["Quote"] },
    { name: "org.Role", members: ["Rep", "VP_Sales"] },
  ],
  attributes: [{ name: "sheet_margin", type: "i64" }],
} };
const request = {
  principal: "org.Role::Rep", action: "sales.Action::approve_quote",
  resource: { kind: "enum_ref", value: "sales.Resource::Quote" },
  context: [{ name: "sheet_margin", value: { kind: "i64Decimal", value: "20" } }],
};
const permit = {
  id: "approve", effect: "permit", principalMatch: request.principal, actionMatch: request.action,
  resourceMatch: request.resource, when: [{ attribute: "sheet_margin", op: "gt", value: { kind: "i64Decimal", value: "0" } }],
};
const forbid = { op: "putRule", rule: { id: "freeze", effect: "forbid", principalMatch: "*",
  actionMatch: "*", resourceMatch: { kind: "blank" }, when: [] } };

export async function policy(run, save) {
  const wasm = compileBuild(loadPolicyWasm());
  const kit = createPolicy({ wasm });
  const host = createDurablePolicy({ wasm, store: {
    doc: "quotes", actor: "cli", brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), requireBuild: true, sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "seed", baseTx: "0", edits: [setVocabulary, { op: "putRule", rule: permit }] });
  const { state } = await host.read();
  const start = await host.pin("0"), end = await host.pin();
  const proof = { members: [end], state: createLink(readFileSync(linkWasmUrl)).init() };
  const catalog = { branches: [], cuts: [{ name: "sales", proof }], tags: [{ name: "review", cut: "sales" }] };
  const pins = save("policy.pins", { start, end, catalogDigest: hash(catalog) });
  const history = save("policy.bundle", { slice: await host.slice("0"), catalog });
  const file = save("policy.json", state);
  const requests = [{ ...request, principal: "org.Role::VP_Sales" }, request];
  const batch = canonical({ requests });
  const input = { state, ctx, edits: [forbid], requests };
  const candidate = kit.preview(input);
  assert.ok(candidate.audit.findings.some(f => f.code === "ShadowedPermit"));
  assert.deepEqual(candidate.flips, [{ index: 1, before: "allow", after: "deny" }]);
  const commands = [
    ["inspect", "--skip", "1", "--limit", "1"], ["audit"],
    ["trace", "--target", canonical(request)],
    ["impact", "--target", batch, "--set", canonical(forbid)],
    ["preview", "--set", canonical(forbid), "--query", batch],
  ];
  for (const [verb, ...flags] of commands) {
    const status = verb === "preview" ? 2 : 0;
    const result = run([verb, file, ...flags], "", status);
    assert.equal(result.digest, end.stateDigest);
    for (const at of [`rev:${end.tx}`, "cut:sales", "tag:review"]) {
      assert.deepEqual(run([verb, history, "--kind", "policy", "--at", at, "--pins", pins, ...flags], "", status), result);
    }
    if (verb === "inspect") {
      assert.equal(result.counts.permit, 1);
      assert.equal(result.omitted, 3);
      assert.deepEqual(result.items, [{ kind: "enum", ...kit.inspect({ state }).enums[1] }]);
    } else if (verb === "audit") {
      assert.deepEqual(result.items, kit.audit({ state }).findings);
    } else if (verb === "trace") {
      const { steps, ...decision } = kit.trace({ state, request });
      assert.deepEqual(result.items, [decision, ...steps]);
    } else if (verb === "impact") {
      assert.deepEqual(result.items, kit.impact(input).flips);
    } else {
      assert.deepEqual(result.diff, candidate.diff);
      assert.deepEqual(result.items, candidate.flips);
      assert.deepEqual(result.audit.items, candidate.audit.findings);
    }
  }
  const changed = kit.apply({ state, ctx, baseTx: state.tx, edits: [forbid] }).state;
  const skipped = run(["audit", "-", "--skip", "256"], changed, 2);
  assert.equal(skipped.omitted, candidate.audit.findings.length);
  const denied = run(["trace", "-", "--target", canonical(request)], changed);
  assert.equal(denied.items[0].decision, "deny");
  const typo = { ...request, principal: "org.Role::VP_Sale" };
  assert.equal(run(["trace", "-", "--target", canonical(typo)], state, 2).items[0].reason, "UnknownEnumMember");
  const context = [{ name: "sheet_margin", value: { kind: "errorCode", value: "#DIV/0!" } }];
  const errored = run(["trace", "-", "--target", canonical({ ...request, context })], state, 2);
  assert.equal(errored.items[0].reason, "ErroredInput");
  assert.deepEqual(errored.items[0].errors, context);
  const invalid = canonical({ op: "putRule", rule: { ...permit, principalMatch: typo.principal } });
  const invalidPreview = run(["preview", "-", "--set", invalid, "--query", batch], state, 2);
  assert.ok(invalidPreview.audit.items.some(f => f.code === "UnknownEnumMember"));
  assert.deepEqual(invalidPreview.items, []);
  assert.equal(invalidPreview.audit.digest, null);
  assert.equal(run(["impact", "-", "--target", batch, "--set", invalid], state, 2).summary, "UnknownEnumMember");
  run(["impact", "-", "--target", batch], state, 1);
  run(["impact", "-", "--target", "{}", "--set", canonical(forbid)], state, 1);
  run(["trace", "-", "--target", "not-json"], state, 1);
  run(["audit", "-", "--query", batch], state, 1);
}
