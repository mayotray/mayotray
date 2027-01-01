import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterAll, expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import {
  canonical, compileBuild, createKvSliceArchive, createKvStorage, createSession, MemoryStorage,
  type BrainPort, type StorageAdapter,
} from "@mayotray/host";
import { runStorageAdapterSuite, type StorageAdapterFixture } from "@mayotray/host/testing";
import { createMemoryKV, type TransactionalKV, type SnapshotReader } from "@mayotray/kv";
import { createSqliteKV } from "@mayotray/kv/sqlite";
import { createDurableTodos, createTodos, type Snapshot } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";

const tmp = mkdtempSync(join(tmpdir(), "mayotray-kv-"));
const dbs = new Set<ReturnType<typeof createSqliteKV>>();
let sequence = 0;
const next = () => join(tmp, String(++sequence) + ".sqlite");
function sqlite(path: string) {
  const kv = createSqliteKV({ path });
  dbs.add(kv);
  return kv;
}
afterAll(() => {
  for (const db of dbs) db.close();
  rmSync(tmp, { recursive: true, force: true });
});
const bytes = (value: string) => new TextEncoder().encode(value);
const brain = createBrain({ wasm: loadBrainWasm() });
const wasm = compileBuild(loadTodosWasm());
const ctx = { clockMs: "7", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "board";
const prefix = ["mayotray.host/1", "test", doc];
const keyAt = (kind: string, tx: number) => [...prefix, kind, String(tx).padStart(20, "0")];

it("opens and initializes the same new SQLite KV file concurrently despite a busy WAL switch", async () => {
  const path = next();
  using blocker = new DatabaseSync(path);
  blocker.exec("BEGIN IMMEDIATE");
  const workers = Array.from({ length: 3 }, (_, id) => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.module).then(({ createSqliteKV }) => {
      parentPort.once("message", async () => {
        parentPort.postMessage("opening");
        const kv = createSqliteKV({ path: workerData.path });
        try {
          await kv.put([String(workerData.id)], Uint8Array.of(workerData.id));
        } finally {
          kv.close();
        }
      });
      parentPort.postMessage("ready");
    });
  `, { eval: true, workerData: { id, path, module: import.meta.resolve("@mayotray/kv/sqlite") } }));
  const exits = Promise.allSettled(workers.map(worker => once(worker, "exit")));
  try {
    await Promise.all(workers.map(worker => once(worker, "message")));
    const opening = workers.map(worker => once(worker, "message"));
    workers.forEach(worker => worker.postMessage("go"));
    expect(await Promise.all(opening)).toEqual([["opening"], ["opening"], ["opening"]]);
    await setTimeout(150);
    blocker.exec("ROLLBACK");
    expect(await exits).toEqual(workers.map(() => ({ status: "fulfilled", value: [0] })));
    const entries = await sqlite(path).scan([]);
    expect(entries.map(([key, entry]) => [key, [...entry.value]])).toEqual([[["0"], [0]], [["1"], [1]], [["2"], [2]]]);
    expect(entries.map(([, entry]) => entry.version).sort()).toEqual(["1", "2", "3"]);
  } finally {
    if (blocker.isTransaction) blocker.exec("ROLLBACK");
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

class Services {
  brain = brain;
  storage = new MemoryStorage();
  actor = "reviewer";
  archive = createKvSliceArchive<Snapshot>(createMemoryKV(), "test");
  allowed = false;
  #kit = createTodos({ wasm });
  authorize() { return this.allowed; }
  sampleContext() { return { ...ctx, clockMs: this.clock() }; }
  sampleRecordedAtMs() { return this.clock(); }
  clock() { return ctx.clockMs; }
  resolveKit() { return this.#kit; }
}

for (const kind of ["literal", "prototype"]) {
  it("binds " + kind + " session services and preserves denials on both factory paths", async () => {
    const options = kind === "prototype" ? new Services() : {
      brain, storage: new MemoryStorage(), actor: "reviewer", allowed: false,
      archive: createKvSliceArchive<Snapshot>(createMemoryKV(), "test"),
      authorize() { return this.allowed; },
      sampleContext() { return { ...ctx, clockMs: this.clock() }; },
      sampleRecordedAtMs() { return this.clock(); },
      clock() { return ctx.clockMs; },
      resolveKit() { return createTodos({ wasm }); },
    };
    const session = createSession(options);
    const store = session.store(doc);
    expect(store.archive).toBe(options.archive);
    expect(store.resolveKit!("current").validate).toBeTypeOf("function");
    expect(store.clock!()).toBe("7");
    expect(store.requireBuild).toBe(true);
    const direct = createDurableTodos({ store, wasm });
    const board = session.open(doc, createDurableTodos, { wasm });
    await expect(direct.create({ requestId: "direct" })).rejects.toMatchObject({ code: "Forbidden" });
    await expect(board.create({ requestId: "open" })).rejects.toMatchObject({ code: "Forbidden" });
    expect(await options.storage.head(doc)).toBeNull();
    options.allowed = true;
    const unmeasured = session.open(doc, createDurableTodos, { wasm: new WebAssembly.Module(loadTodosWasm()) });
    await expect(unmeasured.create({ requestId: "unmeasured" })).rejects.toMatchObject({ code: "BuildUnavailable" });
    expect(await options.storage.head(doc)).toBeNull();
    await board.create({ requestId: "allowed" });
    expect(await direct.revisionAt()).toMatchObject({ clockMs: "7", recordedAtMs: "7" });
    expect((await board.seal()).end).toEqual(await direct.pin());
    options.allowed = false;
    await expect(board.snapshot()).rejects.toMatchObject({ code: "Forbidden" });
    const input = { wasm };
    Object.assign(input, { store });
    expect(() => session.open(doc, createDurableTodos, input)).toThrow("InvalidSession");
  });
}

async function seed(kv: TransactionalKV, count = 1) {
  const storage = createKvStorage(kv, "test");
  const archive = createKvSliceArchive<Snapshot>(kv, "test");
  const reopen = (port: BrainPort = brain) => createSession({
    actor: "reviewer", authorize: () => true, sampleContext: () => ctx, brain: port, storage, archive,
  }).open(doc, createDurableTodos, { wasm });
  const board = reopen();
  await board.create({ requestId: "init" });
  for (let tx = 1; tx <= count; tx++) {
    await board.apply({ requestId: `edit-${tx}`, baseTx: String(tx - 1),
      edits: [{ op: "upsertList", list: { id: "work", name: `List ${tx}` } }] });
  }
  return { board, storage, reopen };
}

for (const backend of ["memory", "sqlite"]) {
  const open = (path: string) => backend === "memory" ? createMemoryKV() : sqlite(path);

  it(backend + " rejects mismatched head commit digests on warm and cold reads", async () => {
    const kv = open(next());
    const { board, reopen, storage } = await seed(kv);
    const key = [...prefix, "meta"];
    const meta = JSON.parse(new TextDecoder().decode((await kv.get(key))!.value));
    expect(meta.digest).toBe((await board.pin()).commitDigest);
    for (const digest of ["0".repeat(64), null, "invalid"]) {
      await kv.put(key, bytes(canonical({ ...meta, digest })));
      await expect(storage.load(doc)).rejects.toMatchObject({ code: "CorruptHistory" });
      await expect(board.pin()).rejects.toMatchObject({ code: "CorruptHistory" });
      await expect(reopen().pin()).rejects.toMatchObject({ code: "CorruptHistory" });
    }
  });

  it(backend + " recovers past malformed checkpoints only through a verified retained journal", async () => {
    const kv = open(next());
    const { board, reopen, storage } = await seed(kv, 65);
    const pin = await board.pin();
    const key = keyAt("checkpoint", 64);
    const { checkpoint } = (await storage.load(doc))!;
    expect(checkpoint.revision.tx).toBe("64");
    checkpoint.revision.engine = "other/1";
    for (const invalid of [canonical(checkpoint), "{}", "{"]) {
      await kv.put(key, bytes(invalid));
      expect((await storage.load(doc))!.checkpoint.revision.tx).toBe("0");
      expect(await reopen().pin()).toEqual(pin);
    }
    const entryKey = keyAt("entry", 32);
    const entry = JSON.parse(new TextDecoder().decode((await kv.get(entryKey))!.value));
    entry.commit.header.build = "changed";
    await kv.put(entryKey, bytes(canonical(entry)));
    await expect(reopen().pin()).rejects.toMatchObject({ code: "CorruptHistory" });
  }, 20_000);

  it(backend + " refuses mismatched compaction revisions and never recovers below the floor", async () => {
    const kv = open(next());
    const { board, storage, reopen } = await seed(kv);
    const before = await kv.scan([]);
    const { state, revision } = await board.snapshot();
    const pin = await board.pin();
    const checkpoint = { revision: { ...revision, digest: "0".repeat(64) }, rows: board.kit.toRows(state) };
    await expect(storage.compact!(doc, "0", checkpoint, pin.commitDigest)).rejects.toMatchObject({ code: "Conflict" });
    expect(await kv.scan([])).toEqual(before);
    await board.sealAndCompactThrough("1");
    expect(await reopen().pin()).toEqual(pin);
    for (const [key, data] of before) {
      if (key[3] === "entry" || key[3] === "checkpoint") await kv.put(key, data.value);
    }
    await kv.put(keyAt("checkpoint", 1), bytes("{}"));
    await expect(storage.load(doc)).rejects.toMatchObject({ code: "CorruptHistory" });
    await expect(reopen().pin()).rejects.toMatchObject({ code: "CorruptHistory" });
  });

  it.each(["checkRead", "verifyRetained"] as const)(backend + " preflights Brain.%s before sealing or pruning", async missing => {
    const kv = open(next());
    const { board, reopen } = await seed(kv);
    const partial: BrainPort = { ...brain };
    delete partial[missing];
    const reader = reopen(partial);
    const before = await kv.scan([]);
    await expect(reader.sealAndCompactThrough("1")).rejects.toMatchObject({ code: "CapabilityNotInstalled" });
    const incompatible = reopen({ ...brain, [missing]: () => ({ tx: "0" }) });
    await expect(incompatible.sealAndCompactThrough("1")).rejects.toMatchObject({ code: "CorruptHistory" });
    expect(await kv.scan([])).toEqual(before);
    await board.seal("1");
    const sealed = await kv.scan([]);
    await expect(reader.compact("1")).rejects.toMatchObject({ code: "CapabilityNotInstalled" });
    expect(await kv.scan([])).toEqual(sealed);
    expect(await reopen(partial).pin("0")).toEqual(await board.pin("0"));
  });

  it(backend + " preserves tuple order, isolated bytes, snapshot lifetime and conditional batches", async () => {
    const path = next();
    const kv = open(path);
    const keys = [[""], ["a"], ["a", ""], ["a", "b"], ["a\0b"], ["a/b"], ["\uFEFF"], ["😀"]];
    const value = bytes("one");
    for (const key of keys) await kv.put(key, value);
    value.fill(0);
    expect((await kv.scan([])).map(row => row[0])).toEqual(keys);
    expect((await kv.scan(["a"], { reverse: true, after: ["a", "b"], limit: 1 }))[0]?.[0]).toEqual(["a", ""]);
    expect(await kv.scan(["a"], { limit: 0 })).toEqual([]);
    const prior = await kv.putIfAbsent(["a"], bytes("different"));
    expect(prior.value).toEqual(bytes("one"));
    prior.value.fill(0);
    expect((await kv.get(["a"]))?.value).toEqual(bytes("one"));
    await kv.delete(["a"]);
    const second = await kv.putIfAbsent(["a"], bytes("two"));
    expect(second.version).not.toBe(prior.version);
    const writes = [{ key: ["b"], value: bytes("one") }, { key: ["a"], delete: true as const }];
    expect(await kv.commit([{ key: ["a"], version: prior.version }], writes)).toBe("conflict");
    expect(await kv.get(["b"])).toBeNull();
    expect(await kv.commit([{ key: ["a"], version: second.version }, { key: ["b"], version: null }], writes))
      .toBe("committed");
    expect(await kv.get(["a"])).toBeNull();
    await expect(kv.commit([], [...writes, ...writes])).rejects.toThrow("InvalidWrite");
    await expect(kv.put(["\ud800"], value)).rejects.toThrow("InvalidKey");
    let expired!: SnapshotReader;
    await kv.read(r => { expired = r; expect(r.get(["b"])?.value).toEqual(bytes("one")); });
    expect(() => expired.get(["b"])).toThrow("SnapshotClosed");
    await expect(kv.read(async () => 1)).rejects.toThrow("AsyncSnapshotCallback");
    const other = backend === "sqlite" ? sqlite(path) : kv;
    const attempts = await Promise.all([kv, other].map(writer =>
      writer.commit([{ key: ["new"], version: null }], [{ key: ["new"], value: bytes("winner") }])));
    expect(attempts.sort()).toEqual(["committed", "conflict"]);
    expect(await other.get(["a"])).toBeNull();
  });

  it(backend + " passes the host storage adapter suite", async () => {
    await runStorageAdapterSuite((): StorageAdapterFixture => {
      const path = next();
      let kv: TransactionalKV = open(path);
      let fault = "";
      const port = createKvStorage({
        read: fn => kv.read(fn),
        async commit(checks, writes) {
          if (fault === "duringCommit") {
            fault = "";
            throw new Error("Interrupted at publish");
          }
          return kv.commit(checks, writes);
        },
      }, "test");
      const storage: StorageAdapter = {
        ...port,
        async commit(doc, proposal) {
          if (fault === "beforeCommit") { fault = ""; throw new Error("Interrupted before commit"); }
          const result = await port.commit(doc, proposal);
          if (fault === "afterCommit") { fault = ""; throw new Error("Lost reply"); }
          return result;
        },
      };
      return {
        storage, createBrain: () => brain,
        reopen() {
          if (backend === "sqlite") {
            (kv as ReturnType<typeof sqlite>).close();
            kv = sqlite(path);
          }
          return storage;
        },
        inject(mode) { fault = mode; },
        async corrupt(doc, { kind, tx }) {
          const prefix = ["mayotray.host/1", "test", doc];
          const key = [...prefix, kind === "checkpoint" ? "checkpoint" : "entry", tx.padStart(20, "0")];
          const metaKey = [...prefix, "meta"];
          const original = (await kv.get(key))!.value;
          const meta = (await kv.get(metaKey))!.value;
          const data = JSON.parse(new TextDecoder().decode(original));
          if (kind === "checkpoint") data.rows[0].body = "{}";
          if (kind === "beforeImage") data.patch[0].before = "{}";
          if (kind === "revisionDigest") data.revision.digest = "0".repeat(64);
          if (kind === "engine") data.revision.engine = "mayotray.sheet/2";
          if (kind === "gap") await kv.delete(key);
          else await kv.put(key, bytes(canonical(data)));
          if (kind === "engine" || kind === "revisionDigest") {
            await kv.put(metaKey, bytes(canonical({ ...JSON.parse(new TextDecoder().decode(meta)), head: data.revision })));
          }
          return async () => { await kv.put(key, original); await kv.put(metaKey, meta); };
        },
      };
    });
  }, 20_000);
}

it("keeps a SQLite read snapshot stable across a commit from another connection", async () => {
  const path = next(), a = sqlite(path), b = sqlite(path);
  const initial = await a.put(["a"], bytes("old"));
  let pending!: ReturnType<typeof b.put>;
  await a.read(r => {
    expect(r.get(["a"])).toEqual(initial);
    pending = b.put(["a"], bytes("new"));
    expect(r.scan([])).toEqual([[["a"], initial]]);
  });
  expect(await a.get(["a"])).toEqual(await pending);
});

it("SQLite rolls back earlier writes and the version counter on an interrupted batch", async () => {
  const path = next();
  const kv = sqlite(path);
  await kv.put(["one"], bytes("old"));
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON mayotray_kv WHEN length(new.v) = 7 " +
      "BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(kv.commit([], [{ key: ["one"], value: bytes("new") }, { key: ["two"], value: bytes("trigger") }]))
      .rejects.toThrow("interrupted");
    expect(await kv.get(["one"])).toEqual({ value: bytes("old"), version: "1" });
    expect(await kv.get(["two"])).toBeNull();
    expect((await kv.put(["three"], bytes("ok"))).version).toBe("2");
  } finally { db.close(); }
});
