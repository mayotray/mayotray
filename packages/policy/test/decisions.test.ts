import { BacktestRunner, canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurablePolicy, createPolicy, type Edit, type Request, type Rule, type Vocabulary } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { expect, it } from "vitest";
import { approval, ctx, initial, quote } from "./quote.js";

const wasm = compileBuild(loadPolicyWasm());
const kit = createPolicy({ wasm });
const empty = kit.init({ ctx }).state;
const { state } = kit.apply({ state: empty, ctx, baseTx: "0", edits: initial });
const permit: Rule = {
  id: "approve", effect: "permit", principalMatch: quote.principal, actionMatch: quote.action,
  resourceMatch: quote.resource, when: [],
};
const put = (rule: Rule): Edit => ({ op: "putRule", rule });
const bind = (vocabulary: Vocabulary): Edit => ({ op: "setVocabulary", vocabulary });
const apply = (...edits: Edit[]) => kit.apply({ state, ctx, baseTx: state.tx, edits });
const count = (value: string) => ({ kind: "i64Decimal" as const, value });
const margin = (value: string): Request => ({ ...quote, context: [{ name: "sheet_margin", value: count(value) }] });

it("makes every selector, predicate and obligation schema-bound even in unreachable rules", () => {
  const bad: [Partial<Rule>, string][] = [
    [{ principalMatch: "org.Role::VP_Sale" }, "UnknownEnumMember"],
    [{ actionMatch: "sales.Action::approve_quotes" }, "UnknownEnumMember"],
    [{ resourceMatch: { kind: "enum_ref", value: "org.Role::Rep" } }, "UnknownEnumMember"],
    [{ when: [{ attribute: "margin", op: "eq", value: count("100") }] }, "UnknownAttribute"],
    [{ when: [{ attribute: "sheet_margin", op: "gt", value: { kind: "text", value: "100" } }] }, "TypeMismatch"],
    [{ when: [{ attribute: "sheet_margin", op: "eq", value: count("9223372036854775808") }] }, "TypeMismatch"],
    [{ effect: "require_approval" }, "MissingObligations"],
    [{ effect: "require_approval", obligations: [{ kind: "approval", role: "org.Role::VP_Sale", quorum: 1 }] }, "UnknownEnumMember"],
    [{ effect: "require_approval", obligations: [{ kind: "approval", role: quote.principal, quorum: 0 }] }, "InvalidObligation"],
  ];
  const original = canonical(state);
  for (const [changes, code] of bad) {
    const edit = put({ ...permit, ...changes });
    expect(() => apply(edit)).toThrow(expect.objectContaining({ code }));
    const result = kit.preview({ state, ctx, edits: [edit], requests: [quote] });
    expect(result.audit.findings).toContainEqual(expect.objectContaining({ code }));
    expect(result.flips).toEqual([]);
  }
  expect(() => apply(put(permit), put(permit))).toThrow(expect.objectContaining({ code: "DuplicateRuleId" }));
  expect(canonical(state)).toBe(original);
});

it("audits invalid drafts without authorizing them or accepting a noncanonical revision", () => {
  const rule = state.rules[0]!;
  const draft = { ...state, rules: [rule, { ...rule, actionMatch: "sales.Action::missing" }] };
  expect(kit.audit({ state: draft }).findings.map(f => f.code)).toEqual(["DuplicateRuleId", "UnknownEnumMember"]);
  expect(() => kit.trace({ state: draft, request: quote })).toThrow(expect.objectContaining({ code: "DuplicateRuleId" }));
  expect(() => kit.validate({ state: { ...state, rules: state.rules.toReversed() } }))
    .toThrow(expect.objectContaining({ code: "NonCanonical" }));
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [approval] }))
    .toThrow(expect.objectContaining({ code: "Conflict", details: { headTx: state.tx } }));
  const max = "18446744073709551615";
  expect(() => kit.apply({ state: { ...state, tx: max }, ctx, baseTx: max, edits: [approval] }))
    .toThrow(expect.objectContaining({ code: "LimitExceeded" }));
});

it("sorts obligations independently of priority and evaluates every predicate on both sides of a forbid", () => {
  const review = put({ ...permit, effect: "require_approval", priority: 100, obligations: [
    { kind: "approval", role: "org.Role::VP_Sales", quorum: 3 },
    { kind: "approval", role: "org.Role::Rep", quorum: 2 },
  ] });
  const block = put({ ...permit, id: "loss", effect: "forbid", priority: -100, when: [
    { attribute: "sheet_margin", op: "lt", value: count("0") },
    { attribute: "sheet_margin", op: "ne", value: count("1") },
  ] });
  const changes = [review, block, approval];
  const mutation = apply(...changes);
  expect(apply(...changes.toReversed())).toEqual(mutation);
  expect(mutation.diff.changedInputs.map(c => c.element.named.key)).toEqual(["rule/approve", "rule/loss", "rule/low_margin"]);
  const proof = kit.trace({ state: mutation.state, request: quote });
  expect(proof.decision).toBe("require_approval");
  expect(proof.obligations.map(o => o.quorum)).toEqual([2, 1, 3]);
  expect(proof.steps.at(-1)?.predicates.map(w => w.matched)).toEqual([false, true]);
  expect(kit.trace({ state: mutation.state, request: margin("-1") })).toMatchObject({
    decision: "deny", reason: "Forbid", matchedForbids: ["loss"], matchedApprovals: ["approve", "low_margin"],
    matchedPermits: ["quote"], obligations: [],
  });
  const requests = [margin("0"), margin("-1"), { ...quote, principal: "org.Role::VP_Sales" }];
  expect(kit.impact({ state, ctx, edits: changes, requests }).flips).toEqual([
    { index: 0, before: "allow", after: "require_approval" }, { index: 1, before: "allow", after: "deny" },
  ]);
});

it("revalidates the whole vocabulary and replays old requests under new member deprecations", () => {
  const broad = { ...permit, principalMatch: "*" };
  const { state: before } = kit.apply({ state: empty, ctx, baseTx: "0", edits: [bind(state.vocabulary), put(broad)] });
  const edit = bind({ ...state.vocabulary, enums: state.vocabulary.enums.map(e =>
    e.name === "org.Role" ? { ...e, deprecated: ["Rep"] } : e) });
  expect(() => apply(edit)).toThrow(expect.objectContaining({ code: "DeprecatedEnumMember" }));
  const args = { state: before, ctx, edits: [edit], requests: [quote, { ...quote, principal: "org.Role::VP_Sales" }] };
  const result = kit.preview(args);
  expect(result.flips).toEqual([{ index: 0, before: "allow", after: "deny" }]);
  expect(result.flips).toEqual(kit.impact(args).flips);
  expect(result.diff.changedInputs.map(c => c.element.named.key)).toEqual(["vocabulary"]);
  expect(result.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["decision"]);
  expect(() => kit.impact({ ...args, requests: Array(129).fill(quote) })).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
});

it("requires exact secret identity, typed environment, and no hidden payload", () => {
  const key = { kind: "secret_ref", key: "export", scope: "pipeline" } as const;
  const region = { kind: "enum_ref", value: "org.Region::EU" } as const;
  const env = { kind: "text", value: "production" } as const;
  const active = { kind: "bool", value: true } as const;
  const schema = bind({ ...state.vocabulary,
    enums: [...state.vocabulary.enums, { name: "org.Region", members: ["EU", "US"] }],
    attributes: [
      { name: "region", type: "enum_ref", enumName: "org.Region" }, { name: "env", type: "text" },
      { name: "active", type: "bool" }, { name: "credential", type: "secret_ref" },
    ],
  });
  const context = [{ name: "region", value: region }, { name: "env", value: env },
    { name: "active", value: active }, { name: "credential", value: key }];
  const rule: Rule = { ...permit, actionMatch: "sales.Action::use_key", resourceMatch: key,
    when: context.map(({ name, value }) => ({ attribute: name, op: "eq", value })) };
  const request = { ...quote, action: rule.actionMatch, resource: key, context };
  const next = apply(schema, put(rule)).state;
  expect(kit.trace({ state: next, request }).decision).toBe("allow");
  for (const patch of [
    { resource: { ...key, key: "other" } }, { resource: { ...key, scope: "billing" } },
    { context: context.slice(1) }, { context: [...context, ...context] },
    { context: [{ name: "region", value: { ...region, value: "org.Region::APAC" } }, ...context.slice(1)] },
  ]) expect(kit.trace({ state: next, request: { ...request, ...patch } }).decision).toBe("deny");
  const block = put({ ...rule, id: "embargo", effect: "forbid", when: [{ attribute: "region", op: "eq", value: region }] });
  expect(kit.impact({ state: next, ctx, edits: [block], requests: [request] }).flips)
    .toEqual([{ index: 0, before: "allow", after: "deny" }]);
  const extra = { ...request, resource: { ...key, bytes: "not accepted" } };
  expect(() => kit.trace({ state: next, request: extra })).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
});

it("re-decides event history against an alternate approval policy without writing to live storage", async () => {
  const storage = new MemoryStorage();
  const host = createDurablePolicy({ wasm, store: {
    storage, authorize: () => true, actor: "test", sampleContext: () => ctx, doc: "policy", requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }),
  } });
  await host.create({ requestId: "init" });
  await host.apply({ requestId: "event", txMeta: { cause: "event" }, baseTx: "0", edits: initial });
  const bytes = storage.exportBytes();
  const runner = await BacktestRunner.open(await host.slice("0"), await host.pin(), () => host.kit);
  const replay = await runner.run(() => [approval]);
  expect(replay.grade).toBe("re-decide");
  expect(kit.trace({ state: replay.state, request: quote }).decision).toBe("require_approval");
  expect((await host.trace({ request: quote })).decision).toBe("allow");
  expect(storage.exportBytes()).toEqual(bytes);
});
