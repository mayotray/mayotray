import { canonical, compileBuild, createWasmBrainPort, MemoryStorage, UseLog } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import { createConfig, createDurableConfig, type Edit, type Key } from "@mayotray/config";
import { exportDotenv, importDotenv } from "@mayotray/config/dotenv";
import { exportToml, importToml } from "@mayotray/config/toml";

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const key = "finance.min_margin_bps";
export const margin = (layer: string, value: string, sealed = false): Edit => ({
  op: "set", assignment: { layer, key, sealed, value: { kind: "decimal_bps", value } },
});
export const edits: Edit[] = [
  { op: "setKey", schema: { key, type: "decimal_bps", min: "0", max: "10000" } },
  margin("global", "1000"), margin("org", "2000", true),
  { op: "setKey", schema: { key: "billing.gateway", type: "secret_ref" } },
  { op: "set", assignment: { key: "billing.gateway", layer: "org",
    value: { kind: "secret_ref", key: "stripe_live_key", scope: "billing" } } },
  { op: "setKey", schema: { key: "sales.enabled", type: "bool", flag: true } },
  { op: "set", assignment: { key: "sales.enabled", layer: "app", value: { kind: "bool", value: true } } },
  { op: "setEnum", vocabulary: { id: "org.Role", layer: "org", members: [
    { name: "Rep", status: "active" }, { name: "VP_Sales", status: "active" }, { name: "CFO", status: "active" },
  ] } },
  { op: "setKey", schema: { key: "sales.approver", type: "enum_ref", enumId: "org.Role", allowedValues: ["VP_Sales", "CFO"] } },
  { op: "set", assignment: { key: "sales.approver", layer: "tray",
    value: { kind: "enum_ref", enumId: "org.Role", member: "CFO" } } },
];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function runInterchange(wasm: BufferSource | WebAssembly.Module) {
  const kit = createConfig({ wasm });
  const keys: Key[] = [
    { key: "finance.units", type: "i64" },
    { key: "finance.floor_bps", type: "decimal_bps", min: "0", max: "10000" },
    { key: "ui.banner", type: "text" },
    { key: "ui.enabled", type: "bool", flag: true },
    { key: "ui.review", type: "enum_ref", enumId: "ui.Review" },
  ];
  const definitions: Edit[] = [
    { op: "setEnum", vocabulary: { layer: "global", id: "ui.Review", members: [{ name: "Approved", status: "active" }] } },
    ...keys.map((schema): Edit => ({ op: "setKey", schema })),
  ];
  const tomlOptions = { layer: "global", keys };
  const dotenvOptions = { layer: "app", keys, prefix: "APP_", delimiter: "__" };
  const toml = `[finance]
units = 9_007_199_254_740_993
floor_bps = 2.50e2
[ui]
banner = 'Original'
enabled = true
review = "Approved"
`;
  const dotenv = String.raw`export APP_finance__floor_bps=300 # override
APP_ui__banner="Public # preview\nsecond line"
APP_ui__enabled=false
`;
  function apply(base: Edit[], overrides: Edit[]) {
    const first = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [...definitions, ...base] });
    const { state, diff } = kit.apply({ state: first.state, ctx, baseTx: "1", edits: overrides });
    return { state, diff, traces: keys.map(({ key }) => kit.trace({ state, key })), audit: kit.audit({ state }) };
  }
  const result = apply(importToml(toml, tomlOptions), importDotenv(dotenv, dotenvOptions));
  const canonicalToml = exportToml(result.state.assignments.filter(row => row.layer === "global"), tomlOptions);
  const canonicalDotenv = exportDotenv(result.state.assignments.filter(row => row.layer === "app"), dotenvOptions);
  const replayed = apply(importToml(canonicalToml, tomlOptions), importDotenv(canonicalDotenv, dotenvOptions));
  assert(canonical(replayed) === canonical(result), "Interchange changed the config state, diff, audit or provenance");
  assert(result.traces[0]?.effective?.value.kind === "i64" &&
    result.traces[0].effective.value.value === "9007199254740993", "Lost precise integer");
  assert(result.traces[1]?.effective?.winningLayer === "app" &&
    result.traces[1].effective.overriddenLayers.join(",") === "global", "Lost layer provenance");
  assert(result.traces[3]?.effective?.value.kind === "bool" && !result.traces[3].effective.value.value, "Lost false override");
  return { ...result, canonicalToml, canonicalDotenv };
}

export async function runPublication(bytes: Record<"config" | "sheet" | "link", BufferSource>) {
  const wasm = compileBuild(bytes.config);
  const module = compileBuild(bytes.sheet);
  const link = createLink(bytes.link);
  const storage = new MemoryStorage();
  const options = {
    actor: "reviewer", storage, brain: createWasmBrainPort(module), requireBuild: true,
    authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs,
  };
  const store = { ...options, doc: "guardrails" };
  const config = createDurableConfig({ wasm, store });
  const sheet = createWorkbook({ module, doc: "model", ...options });
  await sheet.create({ requestId: "init-sheet" });
  await config.create({ requestId: "init-config" });
  const start = await config.pin();
  const command = { requestId: "configure", baseTx: "0", edits };
  const receipt = await config.apply(command);
  assert(await config.apply(command) === receipt, "Receipt changed on retry");
  const end = await config.pin();
  const snapshot = await config.snapshot();
  const sourceRev = snapshot.revision;
  const selector = `key/${key}`;
  const cell = { sheetId: 1, row: 1, col: 1 };
  const mappingVersion = "margin-v1";
  const binding = {
    id: "margin", source: { doc: store.doc, element: { named: { namespace: "mayotray.config", key: selector } } },
    target: { doc: "model", element: { sheetCell: cell } }, enabled: true, mode: "push" as const, transform: mappingVersion,
  };
  let registry = link.add(link.init(), binding);
  const { changes } = await config.changesSince({ tx: start.tx });
  const { deliveries } = link.plan({
    state: registry, sourceDoc: store.doc, sourceRev,
    changes: changes.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents]),
  });
  const [delivery] = deliveries;
  assert(delivery && deliveries.length === 1, "Expected exactly one delivery");
  const value = link.validateScalar(await config.exportValue({ at: sourceRev.tx, selector }));
  assert(value.kind === "i64Decimal" && value.value === "2000", "Lost the sealed value");
  const { requestId } = delivery;
  await sheet.apply({ requestId, baseTx: "0", edits: [{ op: "set", ...cell, input: value.value }] });
  const targetRev = await sheet.head();
  registry = link.recordDelivery({
    state: registry, linkId: binding.id, sourceRev,
    outcome: { kind: "applied", requestId, targetTx: targetRev.tx, targetRev, mappingVersion },
  });
  const inputPins = [end, await sheet.pin(targetRev.tx)];
  const cut = link.checkCut({
    state: registry, members: inputPins.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })),
  });
  assert(cut.consistent && cut.settled, "Unsettled cut");
  const published = await new UseLog().publish({ report: "margin", inputPins }, async () => ({
    output: await sheet.read({ at: targetRev.tx, ...cell, width: 1, height: 1 }),
    checks: { cut }, builds: inputPins.map(pin => pin.buildDigest),
  }));
  const before = storage.exportBytes();
  const trace = await config.trace({ key });
  const blocked = [margin("app", "500")];
  const preview = await config.preview({ ctx, edits: blocked });
  const impact = await config.impact({ edits: blocked });
  assert(trace.effective?.sealedBy === "org" && preview.audit[0]?.code === "sealed_override" &&
    preview.diff.effective.length === 0 && impact.keys[0] === key, "Seal was ignored");
  const branch = await config.branchAt(sourceRev);
  const draft = await branch.withEdits({ ctx, edits: [margin("org", "2500", true)] });
  assert(draft.state.tx === "2", "Branch did not preserve tx");
  const slice = await config.slice(start.tx, end.tx, end);
  const { reexecute } = createDurableConfig({ wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false } });
  const replay = await reexecute(slice, { start, end });
  assert(canonical(replay) === canonical({ grade: "re-execute", ...snapshot }), "Detached replay mismatch");
  const after = storage.exportBytes();
  assert(before.length === after.length && before.every((byte, i) => byte === after[i]), "Read wrote to storage");
  return canonical({
    published, snapshot, trace, preview, impact, registry, slice, replay, draft: draft.state,
    storage: new TextDecoder().decode(after), interchange: runInterchange(bytes.config),
  });
}
