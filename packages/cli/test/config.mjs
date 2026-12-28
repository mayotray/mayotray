import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConfig, createDurableConfig } from "@mayotray/config";
import { loadConfigWasm } from "@mayotray/config/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const hash = value => createHash("sha256").update(canonical(value)).digest("hex");
const margin = "finance.margin_bps";
const flag = "features.export";
const role = { id: "org.Role", layer: "org", members: [{ name: "Rep", status: "active" }, { name: "CFO", status: "active" }] };
const edits = [
  { op: "setEnum", vocabulary: role },
  { op: "setKey", schema: { key: margin, type: "decimal_bps", min: "0", max: "10000" } },
  { op: "setKey", schema: { key: flag, type: "bool", flag: true } },
  { op: "setKey", schema: { key: "billing.token", type: "secret_ref" } },
  { op: "setKey", schema: { key: "sales.role", type: "enum_ref", enumId: role.id } },
  { op: "set", assignment: { key: margin, layer: "global", value: { kind: "decimal_bps", value: "1000" } } },
  { op: "set", assignment: { key: margin, layer: "org", value: { kind: "decimal_bps", value: "2000" }, sealed: true } },
  { op: "set", assignment: { key: flag, layer: "global", value: { kind: "bool", value: false } } },
  { op: "set", assignment: { key: "billing.token", layer: "org",
    value: { kind: "secret_ref", key: "stripe_live_key", scope: "billing" } } },
  { op: "set", assignment: { key: "sales.role", layer: "tray", value: { kind: "enum_ref", enumId: role.id, member: "Rep" } } },
];

export async function config(run, save) {
  const wasm = compileBuild(loadConfigWasm());
  const kit = createConfig({ wasm });
  const host = createDurableConfig({ wasm, store: {
    doc: "config", actor: "cli", brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), requireBuild: true, sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "settings", baseTx: "0", edits });
  const { state } = await host.read();
  const start = await host.pin("0"), end = await host.pin();
  const file = save("config.json", state);
  const proof = { members: [end], state: createLink(readFileSync(linkWasmUrl)).init() };
  const catalog = { branches: [], cuts: [{ name: "release", proof }], tags: [{ name: "live", cut: "release" }] };
  const history = save("config.slice", { slice: await host.slice("0"), catalog });
  const pins = save("config.pins", { start, end, catalogDigest: hash(catalog) });
  const enable = { op: "set", assignment: { key: flag, layer: "app", value: { kind: "bool", value: true } } };
  const blocked = { op: "set", assignment: { key: margin, layer: "app", value: { kind: "decimal_bps", value: "500" } } };
  const commands = [
    ["inspect", "--skip", "1", "--limit", "1"], ["audit"], ["trace", "--target", margin],
    ["impact", "--target", canonical(enable)], ["preview", "--set", canonical(blocked)],
  ];
  for (const [verb, ...args] of commands) {
    const status = verb === "preview" ? 2 : 0;
    const report = run([verb, file, ...args], "", status);
    assert.equal(report.digest, end.stateDigest);
    for (const selector of [end.tx, "cut:release", "tag:live"]) {
      assert.deepEqual(run([verb, history, "--kind", "config", "--at", selector, "--pins", pins, ...args], "", status), report);
    }
    if (verb === "inspect") {
      assert.deepEqual(report.counts, { total: 4, keys: 4, layers: 4, enums: 1, flags: 1, secretRefs: 1 });
      const { key, type } = state.keys[1];
      assert.deepEqual(report.items, [{ key, type }]);
      assert.equal(report.omitted, 3);
      assert.ok(!canonical(report).includes("stripe_live_key"));
    } else if (verb === "audit") {
      assert.deepEqual(report.items, []);
    } else if (verb === "trace") {
      const { key, effective, steps } = kit.trace({ state, key: margin });
      assert.equal(effective.sealedBy, "org");
      assert.deepEqual(report.items, [{ key, effective }, ...steps]);
    } else if (verb === "impact") {
      const { keys, selectors } = kit.impact({ state, edits: [enable] });
      assert.ok(keys.includes(flag) && selectors.length > 0);
      assert.deepEqual(report.items, [...keys.map(key => ({ key })), ...selectors.map(selector => ({ selector }))]);
    } else {
      const { diff, audit } = kit.preview({ state, ctx, edits: [blocked] });
      assert.deepEqual(report.diff, diff);
      assert.deepEqual(report.audit.items, audit);
      assert.equal(report.audit.digest, null);
    }
  }
  const { conflicts } = kit.impact({ state, edits: [blocked] });
  const impact = run(["impact", "-", "--target", canonical(blocked)], state, 2);
  assert.ok(conflicts.some(item => item.severity === "error"));
  assert.deepEqual(impact.items.filter(item => item.conflict).map(item => item.conflict), conflicts);
  const invalid = { ...state, keys: state.keys.map(schema => schema.key === margin ? { ...schema, min: "2500" } : schema) };
  const audit = run(["audit", "-"], invalid, 2);
  assert.deepEqual(audit.items, kit.audit({ state: invalid }));
  assert.ok(audit.items.some(item => item.severity === "error"));
  const skipped = run(["preview", file, "--set", canonical(blocked), "--skip", "256"], "", 2);
  assert.equal(skipped.audit.items.length, 0);
  assert.ok(skipped.audit.omitted > 0);
  const candidate = kit.apply({ state, ctx, baseTx: state.tx, edits: [enable] });
  const clean = run(["preview", file, "--set", canonical(enable)], "");
  assert.deepEqual(clean.items, candidate.diff.effective);
  assert.equal(clean.audit.digest, hash(candidate.state));
  const retire = { op: "setEnum", vocabulary: { ...role, members: [{ name: "Rep", status: "deprecated" }, role.members[1]] } };
  const deprecated = kit.apply({ state, ctx, baseTx: state.tx, edits: [retire] }).state;
  const warning = run(["preview", file, "--set", canonical(retire)], "");
  assert.equal(warning.severity, "warning");
  assert.deepEqual(warning.audit, run(["audit", "-"], deprecated));
  run(["impact", "-", "--target", margin], state, 1);
  run(["preview", "-", "--set", '{"op":"unknown"}'], state, 2);
}
