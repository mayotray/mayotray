import { createHash } from "node:crypto";
import { brainWasmUrl, createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { loadTableWasm } from "@mayotray/table/node";
import { canonical, loadEngine, MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it } from "vitest";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const hash = input => createHash("sha256").update(input).digest("hex");
const brain = createBrain({ wasm: loadBrainWasm() });
const storeFor = (storage, options = {}) => ({
  storage, brain, doc: "sales", actor: "a", requireBuild: true,
  sampleContext: () => ctx, authorize: () => true, ...options,
});
const corrupt = { code: "CorruptHistory" };
const loadSdk = {
  allocations: () => Promise.all([import("@mayotray/allocations"), import("@mayotray/allocations/node")]),
  calendar: () => Promise.all([import("@mayotray/calendar"), import("@mayotray/calendar/node")]),
  commitments: () => Promise.all([import("@mayotray/commitments"), import("@mayotray/commitments/node")]),
  config: () => Promise.all([import("@mayotray/config"), import("@mayotray/config/node")]),
  diagram: () => Promise.all([import("@mayotray/diagram"), import("@mayotray/diagram/node")]),
  doc: () => Promise.all([import("@mayotray/doc"), import("@mayotray/doc/node")]),
  emulate: () => Promise.all([import("@mayotray/emulate"), import("@mayotray/emulate/node")]),
  facts: () => Promise.all([import("@mayotray/facts"), import("@mayotray/facts/node")]),
  graph: () => Promise.all([import("@mayotray/graph"), import("@mayotray/graph/node")]),
  inventory: () => Promise.all([import("@mayotray/inventory"), import("@mayotray/inventory/node")]),
  ledger: () => Promise.all([import("@mayotray/ledger"), import("@mayotray/ledger/node")]),
  markdown: () => Promise.all([import("@mayotray/markdown"), import("@mayotray/markdown/node")]),
  pipeline: () => Promise.all([import("@mayotray/pipeline"), import("@mayotray/pipeline/node")]),
  plan: () => Promise.all([import("@mayotray/plan"), import("@mayotray/plan/node")]),
  policy: () => Promise.all([import("@mayotray/policy"), import("@mayotray/policy/node")]),
  queue: () => Promise.all([import("@mayotray/queue"), import("@mayotray/queue/node")]),
  rates: () => Promise.all([import("@mayotray/rates"), import("@mayotray/rates/node")]),
  reconcile: () => Promise.all([import("@mayotray/reconcile"), import("@mayotray/reconcile/node")]),
  schedule: () => Promise.all([import("@mayotray/schedule"), import("@mayotray/schedule/node")]),
  search: () => Promise.all([import("@mayotray/search"), import("@mayotray/search/node")]),
  sheet: () => Promise.all([import("@mayotray/sheet"), import("@mayotray/sheet/node")]),
  slides: () => Promise.all([import("@mayotray/slides"), import("@mayotray/slides/node")]),
  sql: () => Promise.all([import("@mayotray/sql"), import("@mayotray/sql/node")]),
  table: () => Promise.all([import("@mayotray/table"), import("@mayotray/table/node")]),
  timesheets: () => Promise.all([import("@mayotray/timesheets"), import("@mayotray/timesheets/node")]),
  todos: () => Promise.all([import("@mayotray/todos"), import("@mayotray/todos/node")]),
  video: () => Promise.all([import("@mayotray/video"), import("@mayotray/video/node")]),
  workflow: () => Promise.all([import("@mayotray/workflow"), import("@mayotray/workflow/node")]),
};

async function fixtureFor(name, fixture = durableFixtures[name]) {
  const [sdk, node] = await loadSdk[name]();
  const loader = `load${name[0].toUpperCase()}${name.slice(1)}Wasm`;
  const wasm = new Uint8Array(node[loader](...(name === "sheet" ? ["tier3_full"] : [])));
  const open = store => name === "sheet" ? sdk.createWorkbook({ wasm, ...store }) : fixture.open(sdk, wasm, store);
  return { open, wasm, sdk, fixture };
}

function install(storage, data) {
  storage.importBytes(new TextEncoder().encode(canonical(data)));
}

it.each(Object.entries(durableFixtures))("%s measures raw SDK bytes and rejects invalid authorization and persisted diffs", async (name, fixture) => {
  const { open, wasm, sdk } = await fixtureFor(name, fixture);
  const storage = new MemoryStorage();
  const records = new Map();
  const store = storeFor(storage, {
    archive: { async put(key, value) { records.set(key, value); }, async get(key) { return records.get(key); } },
  });
  const init = { requestId: "init", ...fixture.init?.(sdk) };
  const denied = open({ ...store, authorize: () => undefined });
  await expect(denied.create(init)).rejects.toMatchObject({ code: "Forbidden" });
  expect(await storage.head(store.doc)).toBeNull();

  const live = open({ ...store, authorize: async () => true });
  expect(live.info()).toEqual(loadEngine(new WebAssembly.Module(wasm)).info);
  await live.create(init);
  const command = { requestId: "change", baseTx: "0", edits: fixture.edits(sdk) };
  const saved = await live.apply(command);
  expect(await live.apply(command)).toBe(saved);
  const end = await live.pin();
  expect(end.buildDigest).toBe(hash(wasm));
  const slice = await live.slice("0");
  expect(slice.end).toEqual(end);
  const sealed = await live.seal("1");
  expect(records.get(sealed.key).slice).toEqual(slice);
  expect(Object.keys(records.get(sealed.key).builds)).toEqual([end.buildDigest]);

  const backup = parseCanonical(new TextDecoder().decode(storage.exportBytes()));
  const receipt = backup.documents[0].receipts.find(({ requestId }) => requestId === command.requestId);
  const result = parseCanonical(receipt.result);
  const invalidDiff = {
    ...result.value.changes, changedInputs: ["invalid selector"], recomputedDependents: [],
  };
  result.value.changes = invalidDiff;
  result.value.counts = { changedInputs: 1, recomputedDependents: 0 };
  receipt.result = canonical(result);
  install(storage, backup);
  await expect(live.apply(command)).rejects.toMatchObject(corrupt);

  const entries = backup.documents[0].entries;
  for (const entry of entries) delete entry.commit;
  entries[1].diff = canonical(invalidDiff);
  install(storage, backup);
  await expect(live.changesSince({ tx: "0" })).rejects.toMatchObject(corrupt);
});

it("uses the installed Config parent after an in-place equal-state restore", async () => {
  const { open, fixture } = await fixtureFor("config");
  const aliceStorage = new MemoryStorage(), bobStorage = new MemoryStorage();
  const aliceStore = storeFor(aliceStorage, { actor: "Alice" });
  const alice = open(aliceStore), bob = open(storeFor(bobStorage, { actor: "Bob" }));
  await alice.create({ requestId: "init" });
  await bob.create({ requestId: "init" });
  const alicePin = await alice.pin(), bobPin = await bob.pin();
  expect(alicePin.stateDigest).toBe(bobPin.stateDigest);
  expect(alicePin.commitDigest).not.toBe(bobPin.commitDigest);
  const generation = aliceStorage.generation;
  aliceStorage.importBytes(bobStorage.exportBytes());
  expect(aliceStorage.generation).toBeGreaterThan(generation);

  await alice.apply({ requestId: "entry", baseTx: "0", edits: fixture.edits() });
  const [entry] = await aliceStorage.range("sales", "0", "1");
  expect(entry.commit.header.parentCommitDigest).toBe(bobPin.commitDigest);
  const reopened = await open(aliceStore).read();
  expect(reopened.revision).toEqual(entry.revision);
  expect(reopened.state).toEqual((await alice.read()).state);
});

it("atomically rejects a staged write whose parent was replaced by a restore", async () => {
  const { open, fixture } = await fixtureFor("config");
  const replacement = new MemoryStorage();
  const bob = open(storeFor(replacement, { actor: "Bob" }));
  await bob.create({ requestId: "init" });
  class RestoringStorage extends MemoryStorage {
    commit(doc, proposal) {
      if (proposal.entry.base) this.importBytes(replacement.exportBytes());
      return super.commit(doc, proposal);
    }
  }
  const storage = new RestoringStorage();
  const alice = open(storeFor(storage, { actor: "Alice" }));
  await alice.create({ requestId: "init" });
  expect((await alice.pin()).stateDigest).toBe((await bob.pin()).stateDigest);
  await expect(alice.apply({ requestId: "entry", baseTx: "0", edits: fixture.edits() }))
    .rejects.toMatchObject({ code: "Conflict", details: { headTx: "0" } });
  expect(storage.exportBytes()).toEqual(replacement.exportBytes());
});

it("scopes init receipts to the engine but not to its build", async () => {
  const { open, wasm, sdk } = await fixtureFor("config");
  const calendar = await fixtureFor("calendar");
  const store = storeFor(new MemoryStorage());
  const input = { requestId: "init" };
  const config = open(store);
  const saved = await config.create(input);
  await expect(calendar.open(store).create(input)).rejects.toMatchObject({ code: "RequestMismatch" });
  const updated = new Uint8Array(wasm.length + 4);
  updated.set(wasm);
  updated.set([0, 2, 1, 97], wasm.length);
  expect(hash(updated)).not.toBe(hash(wasm));
  await expect(sdk.createDurableConfig({ wasm: updated, store: { ...store, build: "new" } }).create(input)).resolves.toBe(saved);

  const backup = parseCanonical(new TextDecoder().decode(store.storage.exportBytes()));
  const [receipt] = backup.documents[0].receipts;
  receipt.fingerprint = hash(canonical({ doc: store.doc, actor: store.actor, method: "create", input: {} }));
  install(store.storage, backup);
  await expect(config.create(input)).resolves.toBe(saved);
  await expect(calendar.open(store).create(input)).rejects.toMatchObject({ code: "RequestMismatch" });
});

it.each(["reuse", "duplicate", "lost reply"])("rejects a receipt with an inconsistent engine on %s", async path => {
  const { open } = await fixtureFor("config");
  const wrongEngine = receipt => {
    const result = parseCanonical(receipt.result);
    result.value.engine = "mayotray.calendar/1";
    return { ...receipt, result: canonical(result) };
  };
  class InvalidReceiptStorage extends MemoryStorage {
    async receipt(...args) {
      const receipt = await super.receipt(...args);
      return receipt && wrongEngine(receipt);
    }
    async commit(...args) {
      const decision = await super.commit(...args);
      if (path === "lost reply") throw new Error("Commit reply unavailable");
      if (path === "duplicate") return { kind: "duplicate", receipt: wrongEngine(decision.receipt) };
      return decision;
    }
  }
  const live = open(storeFor(new InvalidReceiptStorage()));
  const input = { requestId: "init" };
  if (path === "reuse") await live.create(input);
  await expect(live.create(input)).rejects.toMatchObject(corrupt);
});

it("reports actionable request and guest selection errors", async () => {
  const config = await fixtureFor("config");
  const { createConfig } = config.sdk;
  const storage = new MemoryStorage();
  expect(() => config.open(storeFor(storage, { brain: undefined }))).toThrow(expect.objectContaining({
    code: "InvalidRequest", details: { field: "store.brain", expected: "BrainPort" },
  }));
  for (const requestId of ["deal:42", "a".repeat(129)]) {
    await expect(config.open(storeFor(storage)).create({ requestId })).rejects.toMatchObject({
      code: "InvalidRequest", details: { field: "requestId", expected: expect.stringContaining("128"), actual: requestId },
    });
  }
  expect(() => createConfig({ wasm: loadTableWasm() })).toThrow(expect.objectContaining({
    code: "EngineProtocol", details: { expected: "mayotray.config", actual: "mayotray.table" },
  }));
  expect(brainWasmUrl.pathname).toMatch(/\/wasm\/mayotray_brain\.wasm$/);
  const memory64 = new Uint8Array(Buffer.from("0061736d010000000503010401", "hex"));
  expect(() => createConfig({ wasm: memory64 })).toThrow(expect.objectContaining({
    code: "EngineProtocol", details: { expected: "wasm32 memory", actual: "memory64" },
  }));
});

it("table row codec rejects duplicate identities and unexpected metadata", async () => {
  const { open, sdk, fixture } = await fixtureFor("table");
  const live = open(storeFor(new MemoryStorage()));
  await live.create({ requestId: "init" });
  await live.apply({ requestId: "entry", baseTx: "0", edits: fixture.edits(sdk) });
  const rows = sdk.toRows((await live.snapshot()).state);
  expect(sdk.fromRows(rows)).toEqual((await live.snapshot()).state);
  for (const row of rows) expect(() => sdk.fromRows([...rows, row])).toThrow();
  const meta = rows.find(({ relation }) => relation === "meta");
  meta.body = canonical({ ...parseCanonical(meta.body), tables: [1] });
  expect(() => sdk.fromRows(rows)).toThrow();
});
