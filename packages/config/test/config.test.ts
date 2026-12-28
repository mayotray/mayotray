import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, loadEngine, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import {
  ConfigError, createConfig, createConfigKit, createDurableConfig,
  type Edit, type Scalar, type Value, type Vocabulary,
} from "@mayotray/config";
import { loadConfigWasm } from "@mayotray/config/node";
import { ctx, edits, key, margin, runPublication } from "./publication.js";

const bytes = loadConfigWasm();
const wasm = compileBuild(bytes);
const kit = createConfig({ wasm });
const genesis = kit.init({ ctx });
const first = kit.apply({ ...genesis, ctx, baseTx: "0", edits });
const { state } = first;
const set = (key: string, value: Value, layer = "app"): Edit => ({ op: "set", assignment: { key, layer, value } });
const apply = (edits: Edit[]) => kit.apply({ state, baseTx: "1", ctx, edits });
const preview = (edits: Edit[]) => kit.preview({ state, ctx, edits });
const symbol = { enumId: "org.Role", member: "CFO" };
const role = state.enums[0]!;
const update = (vocabulary: Vocabulary): Edit => ({ op: "setEnum", vocabulary });

it("publishes canonical snapshots, including stable unordered sets and sparse rows", () => {
  expect(kit.info()).toMatchObject({ kit: "mayotray.config", abi: 1, schema: 1, hooks: [] });
  expect(kit.inspect({ state })).toEqual({ tx: "1", layers: 4, keys: 4, flags: 1, enums: 1, secretRefs: 1 });
  expect(kit.apply({ ...genesis, ctx, baseTx: "0", edits: edits.toReversed() })).toEqual(first);
  expect(kit.validate({ state })).toEqual({ tx: "1" });
  const codec = createConfigKit({ wasm });
  const rows = codec.toRows(state);
  expect(codec.fromRows(rows.toReversed())).toEqual(state);
  expect(() => codec.fromRows([...rows, rows[0]!])).toThrow("CorruptHistory");
  expect(() => codec.fromRows(rows.slice(1))).toThrow("CorruptHistory");
  expect(() => kit.validate({ state: { ...state, keys: state.keys.toReversed() } })).toThrow("InvalidConfig");
  expect(kit.diffRevisions({ before: genesis.state, after: state })).toEqual(first.diff);
  for (const change of [...first.diff.changedInputs, ...first.diff.recomputedDependents]) {
    const selector = change.element.named.key;
    expect(kit.exportValue({ state, selector }).kind, selector).not.toBe("errorCode");
  }
  expect(kit.exportValue({ state, selector: `layer/org/${key}` })).toEqual({
    kind: "text", value: canonical(state.assignments.find(row => row.key === key && row.layer === "org")),
  });
  expect(apply([margin("org", "2000", true)]).diff).toEqual({
    baseTx: "1", tx: "2", v: 1, effective: [], changedInputs: [], recomputedDependents: [],
  });
});

it("explains all layers and previews even rejected overrides without changing the original", () => {
  const before = canonical(state);
  const blocked = margin("app", "1");
  const attempt = preview([blocked]);
  expect(attempt.diff.effective).toEqual([]);
  expect(attempt.audit).toEqual([{ code: "sealed_override", location: `layer/app/${key}`, severity: "error" }]);
  expect(kit.impact({ state, edits: [blocked] })).toEqual({
    keys: [key], conflicts: attempt.audit, selectors: [`key/${key}`, `layer/app/${key}`],
  });
  if (blocked.op !== "set") throw new Error("Missing assignment");
  const candidate = { ...state, assignments: [...state.assignments, blocked.assignment] };
  const trace = kit.trace({ state: candidate, key });
  expect(trace.steps.map(step => step.status)).toEqual(["overridden", "winning", "absent", "sealed"]);
  expect(trace.effective).toEqual({
    value: { kind: "decimal_bps", value: "2000" }, winningLayer: "org", overriddenLayers: ["global"], sealedBy: "org",
  });
  expect(() => apply([blocked])).toThrow("InvalidConfig");
  const release: Edit[] = [{ op: "unset", layer: "org", key }, blocked];
  const result = apply(release);
  expect(preview(release)).toEqual({ diff: result.diff, audit: [] });
  expect(result.diff.effective).toEqual([{ key, before: trace.effective, after: kit.trace({ state: result.state, key }).effective }]);
  expect(canonical(state)).toBe(before);
});

it("distinguishes typed vocabulary edits from effective value deltas and unrelated symbols", () => {
  expect(kit.resolveEnumMember({ state, ...symbol })).toEqual({ ...symbol, layer: "org", status: "active" });
  expect(() => kit.resolveEnumMember({ state, ...symbol, member: "unknown" })).toThrow("UnknownMember");
  const retire = (name: string) => update({
    ...role, members: role.members.map(member => member.name === name ? { name, status: "deprecated" } : member),
  });
  expect(kit.impact({ state, edits: [retire("Rep")] }).keys).toEqual([]);
  expect(kit.impact({ state, edits: [retire("CFO")] })).toEqual({
    keys: ["sales.approver"], conflicts: [], selectors: ["enum/org.Role", "key/sales.approver", "member/org.Role/CFO"],
  });
  const next = apply([retire("CFO")]);
  expect(next.diff.effective).toEqual([]);
  expect(kit.audit({ state: next.state })).toEqual([{ code: "deprecated_member", severity: "warning", location: "key/sales.approver" }]);
  expect(kit.exportValue({ state: next.state, selector: "member/org.Role/CFO" })).toEqual({ kind: "text", value: "deprecated" });
  expect(kit.exportValue({ state, selector: "enum/org.Role" })).toEqual({ kind: "text", value: canonical(role) });
  expect(kit.exportValue({ state, selector: "key/sales.approver" })).toEqual({ kind: "text", value: "CFO" });
  expect(preview([update({ ...role, layer: "global" })]).audit.map(f => f.code)).toContain("namespace_collision");
  expect(preview([update({ ...role, members: [...role.members, role.members[0]!] })]).audit.map(f => f.code)).toContain("duplicate_member");
  expect(preview([set("sales.approver", { kind: "enum_ref", ...symbol, member: "Rep" })]).audit[0]?.code).toBe("not_allowed");
  const remove: Edit[] = [{ op: "removeEnum", id: role.id, layer: role.layer }];
  expect(kit.impact({ state, edits: remove }).keys).toEqual(["sales.approver"]);
  expect(preview(remove).audit.map(f => f.code)).toEqual(expect.arrayContaining(["unknown_enum", "unknown_member"]));
});

it("compares signed i64 endpoints exactly and validates shadowed rows, types and flags", () => {
  const min = "-9223372036854775808", max = "9223372036854775807";
  for (const value of [min, max, "9007199254740993"]) {
    const { state } = apply([{ op: "setKey", schema: { key: "limits.units", type: "i64", min, max } },
      set("limits.units", { kind: "i64", value })]);
    expect(kit.exportValue({ state, selector: "key/limits.units" })).toEqual({ kind: "i64Decimal", value });
  }
  expect(preview([margin("global", "10001")]).audit[0]?.code).toBe("out_of_bounds");
  expect(preview([set("sales.enabled", { kind: "text", value: "true" })]).audit[0]?.code).toBe("type_mismatch");
  expect(preview([{ op: "setKey", schema: { key, type: "decimal_bps", flag: true } }]).audit[0]?.code).toBe("invalid_flag");
  expect(() => apply([margin("global", "-0")])).toThrow("InvalidConfig");
  expect(() => apply([margin("global", "1"), margin("global", "2")])).toThrow("InvalidRequest");
  expect(() => kit.apply({ state, ctx, edits, baseTx: "0" })).toThrow("Conflict");
  expect(() => kit.preview({ state: { ...state, tx: "18446744073709551615" }, ctx, edits })).toThrow("LimitExceeded");
});

it("preserves all six Link tags for unassigned inputs and never masks missing selectors", () => {
  const link = createLink(loadLinkWasm());
  const { state } = apply([{ op: "setKey", schema: { key: "future.name", type: "text" } }]);
  const values: Scalar[] = [
    { kind: "blank" }, { kind: "bool", value: false }, { kind: "text", value: "こんにちは" },
    { kind: "i64Decimal", value: "-9223372036854775808" }, { kind: "floatBits", value: "8000000000000000" },
    { kind: "errorCode", value: "#DIV/0!" },
  ];
  for (const fallback of values) {
    expect(link.validateScalar(kit.exportValue({ state, selector: "key/future.name", fallback }))).toEqual(fallback);
    expect(kit.exportValue({ state, selector: "key/unknown.name", fallback })).toEqual({ kind: "errorCode", value: "#N/A" });
  }
  expect(kit.exportValue({ state, selector: "key/sales.enabled" })).toEqual({ kind: "bool", value: true });
});

it("blocks raw credentials, disguised assignments, malformed frames and accidental handle expansion", () => {
  const selector = "key/billing.gateway";
  const ref = { kind: "secret_ref", key: "stripe_live_key", scope: "billing" } as const;
  expect(kit.exportValue({ state, selector })).toEqual({ kind: "text", value: canonical(ref) });
  for (const value of [
    { ...ref, key: "sk_live_fixture" }, { ...ref, scope: "" }, { ...ref, value: "not a handle" },
    { kind: "text", value: "not a handle" }, "not a handle",
  ]) {
    const bad = set("billing.gateway", value as Value);
    expect(() => apply([bad])).toThrow(ConfigError);
    expect(() => preview([bad])).toThrow(ConfigError);
    expect(() => kit.impact({ state, edits: [bad] })).toThrow(ConfigError);
  }
  expect(preview([{ op: "setKey", schema: { key: "org.AsiaPacificNorthEast", type: "text" } }]).audit).toEqual([]);
  for (const value of ["Bearer fixture", "sk_test_fixture", "ghp_fixture", "-----BEGIN PRIVATE KEY-----", "ASIA0000000000000000"]) {
    const bad = set("sales.enabled", { kind: "text", value });
    expect(() => apply([bad])).toThrow("UnsafeSecret");
    const reply = loadEngine(wasm).run({ op: "apply", v: 1, state, baseTx: "1", ctx, edits: [bad] });
    expect(reply).toEqual({ ok: false, v: 1, code: "UnsafeSecret", details: {} });
  }
  const malformed = { ...state, assignments: state.assignments.map(row =>
    row.key === "billing.gateway" ? { ...row, value: { ...ref, scope: "" } } : row) };
  expect(kit.audit({ state: malformed })[0]?.code).toBe("invalid_secret_ref");
  expect(() => kit.init({ ctx: { ...ctx, seed: "-1" } })).toThrow("InvalidContext");
  expect(() => kit.inspect({ state, op: "apply" } as { state: typeof state })).toThrow("InvalidRequest");
  expect(() => preview(Array.from({ length: 513 }, () => margin("org", "2")))).toThrow("LimitExceeded");
});

it("keeps rejected credential attempts out of Brain and restores sparse rows through undo", async () => {
  const storage = new MemoryStorage();
  const host = createDurableConfig({ wasm, store: {
    doc: "guards", actor: "reviewer", storage, requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "start" });
  await host.apply({ requestId: "define", baseTx: "0", edits });
  const before = storage.exportBytes();
  await expect(host.apply({ requestId: "bad", baseTx: "1",
    edits: [set("billing.gateway", { kind: "text", value: "not a handle" })] })).rejects.toThrow("UnsafeSecret");
  expect(storage.exportBytes()).toEqual(before);
  await host.apply({ requestId: "adjust", baseTx: "1", edits: [margin("org", "3000", true)] });
  const slice = await host.slice("1");
  expect(slice.tail[0]?.patch.map(row => row.relation).sort()).toEqual(["layer", "meta"]);
  await host.undo({ requestId: "undo", baseTx: "2" });
  expect((await host.snapshot()).state).toEqual({ ...state, tx: "3" });
  expect(await host.diffRevisions({ before: "1", after: "2" })).toEqual(apply([margin("org", "3000", true)]).diff);
});

it("delivers an exact sealed amount to a sheet, settles a Cut and replays without live writes", async () => {
  const result = JSON.parse(await runPublication({ config: bytes, sheet: loadSheetWasm("tier0_calc"), link: loadLinkWasm() }));
  expect(result.published.output.rows).toEqual([[["number", "409f400000000000"]]]);
  expect(result.replay).toEqual({ grade: "re-execute", ...result.snapshot });
});
