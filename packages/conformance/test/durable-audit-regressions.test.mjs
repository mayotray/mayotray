import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { brainWasmUrl, createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { routedStorage, SqliteStorage } from "@mayotray/cloudflare";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { loadTableWasm } from "@mayotray/table/node";
import { canonical, loadEngine, MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it } from "vitest";
import { cloudflareBackend } from "./cloudflare-backend.js";
import { durableFixtures, loadFixtureSdk } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const hash = input => createHash("sha256").update(input).digest("hex");
const brain = createBrain({ wasm: loadBrainWasm() });
const storeFor = (storage, options = {}) => ({
  storage, brain, doc: "sales", actor: "a", requireBuild: true,
  sampleContext: () => ctx, authorize: () => true, ...options,
});
const corrupt = { code: "CorruptHistory" };

async function fixtureFor(name, fixture = durableFixtures[name]) {
  const { sdk, wasm } = await loadFixtureSdk(name);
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

it("reopens Cloudflare history tags across adapters but refuses them after same-pin recreation", async () => {
  using db = new DatabaseSync(":memory:");
  const storage = new SqliteStorage(cloudflareBackend(db));
  const { open, fixture } = await fixtureFor("config");
  const store = storeFor(storage, { sampleRecordedAtMs: () => "42" });
  const seed = async () => {
    const config = open(store);
    await config.create({ requestId: "init" });
    await config.apply({ requestId: "edit", baseTx: "0", edits: fixture.edits() });
    return config;
  };
  const config = await seed();
  const review = createHistory({ wasm: loadHistoryWasm() });
  const [scope, name] = ["workspace", "checkpoint"];
  const { identity } = await config.historyAccess();
  const pin = await config.pin();
  await review.tag(scope, name, [config]);

  const reopened = new SqliteStorage(cloudflareBackend(db));
  const routed = routedStorage(async () => reopened);
  const source = open({ ...store, storage: routed });
  expect((await source.historyAccess()).identity).toBe(identity);
  expect((await review.inspect(scope, name, [source]))[0].pin).toEqual(pin);

  db.exec("DELETE FROM head; DELETE FROM live; DELETE FROM journal; DELETE FROM checkpoints; DELETE FROM receipts");
  await expect(reopened.historyIdentity(store.doc)).rejects.toMatchObject({ code: "SourceUnavailable" });
  await seed();
  expect(await source.pin()).toEqual(pin);
  expect((await source.historyAccess()).identity).not.toBe(identity);
  for (const candidate of [config, source]) {
    await expect(review.inspect(scope, name, [candidate])).rejects.toMatchObject({ code: "Forbidden" });
  }
  await expect(review.forkWorkspace(scope, name, [source], new Map([[store.doc, "copy"]])))
    .rejects.toMatchObject({ code: "Forbidden" });
  expect(await storage.head("copy")).toBeNull();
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
