import { readFileSync } from "node:fs";
import { canonical, compileBuild, MemoryStorage, restoreSlice } from "@mayotray/host";
import type { Checkpoint, Proposal, SealedSlice, StorageAdapter } from "@mayotray/host";
import { createWorkbook, type Snapshot } from "@mayotray/sheet";
import { expect, it, vi } from "vitest";
import { routedStorage, SqliteStorage, transaction } from "../src/index.js";
import { nodeSqlite } from "./node-sqlite.js";

const doc = "board";
const digest = "a".repeat(64);
const checkpoint = (tx: string): Checkpoint => ({ revision: { tx, digest, engine: "test/1" }, rows: [] });
const create: Proposal = {
  entry: { base: null, revision: checkpoint("0").revision, build: "test", tier: "test",
    operation: "{}", context: "{}", diff: null, patch: [] },
  receipt: { requestId: "create", fingerprint: digest, tx: "0", result: "{}" },
  checkpoint: checkpoint("0"),
};

it("refuses to compact a missing document or transaction with the same Conflict as MemoryStorage", async () => {
  const { db, backend } = nodeSqlite();
  const sqlite = new SqliteStorage(backend);
  for (const storage of [new MemoryStorage(), sqlite]) {
    await storage.commit(doc, create);
    for (const [id, tx] of [["missing", "1"], [doc, "1"], [doc, "0"]] as const) {
      await expect(storage.compact(id, "0", checkpoint(tx), digest)).rejects.toMatchObject({ name: "HostError", code: "Conflict" });
    }
    expect(await storage.floor(doc)).toBe("0");
    expect(await storage.load(doc)).toMatchObject({ at: create.entry.revision });
  }
  db.prepare("INSERT INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, 0, 2, x'7b')").run(doc, "1".padStart(20, "0"));
  await expect(sqlite.compact(doc, "0", checkpoint("1"), digest)).rejects.toMatchObject({ code: "CorruptHistory" });
  db.close();
});

const module = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
const write = (tx: number) => ({
  requestId: `set-${tx}`, baseTx: String(tx - 1),
  edits: [{ op: "set" as const, sheetId: 1, row: 1, col: 1, input: String(tx) }],
});

function fixture() {
  const sealed = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    put: async (key: string, value: SealedSlice<Snapshot>) => { sealed.set(key, value); },
    get: async (key: string) => sealed.get(key) ?? null,
  };
  const open = (storage: StorageAdapter) => createWorkbook({
    doc, storage, module, archive, requireBuild: true,
    sampleContext: () => ({ clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" }),
  });
  return { open, archive, sealed };
}

it.each(["memory", "sqlite"])("prunes only verified, expired receipts and replays both sides of the floor on %s", async kind => {
  const sqlite = kind === "sqlite" ? nodeSqlite() : null;
  const storage = sqlite ? new SqliteStorage(sqlite.backend) : new MemoryStorage();
  const reopen = (current: StorageAdapter) => current instanceof MemoryStorage
    ? MemoryStorage.importBytes(current.exportBytes()) : new SqliteStorage({ ...sqlite!.backend });
  const { open, archive, sealed } = fixture();
  try {
    const book = open(storage);
    const init = await book.create({ requestId: "create" });
    await storage.commit("other", create);
    const receipts = [init];
    for (let tx = 1; tx <= 12; tx++) receipts.push(await book.apply(write(tx)));
    const end = await book.pin();
    const head = await book.snapshot();
    const prune = { pruneReceiptsBeforeTx: "10" };
    await book.seal("2");
    await book.compact("2");
    expect(await book.create({ requestId: "create" })).toBe(init);
    const live = open(reopen(storage));
    await expect(live.compact("11", archive, prune)).rejects.toMatchObject({ code: "NotSealed" });
    const record = await live.seal("11");
    for (const cutoff of ["-1", "01", "12", "18446744073709551616"]) {
      await expect(live.compact("11", archive, { pruneReceiptsBeforeTx: cutoff })).rejects.toMatchObject({ code: "InvalidRequest" });
    }
    expect(await live.storage.floor!(doc)).toBe("2");
    expect(await live.apply(write(1))).toBe(receipts[1]);
    expect(await live.compact("11", undefined, prune)).toEqual(record.end);
    const cold = open(reopen(live.storage));
    expect(await cold.storage.receipt(doc, "create")).toBeNull();
    expect(await cold.storage.receipt(doc, "set-9")).toBeNull();
    expect(await cold.storage.receipt("other", "create")).toEqual(create.receipt);
    for (const tx of [10, 11, 12]) expect(await cold.apply(write(tx))).toBe(receipts[tx]);
    await expect(cold.apply(write(9))).rejects.toMatchObject({ code: "Conflict" });
    for (const requestId of ["set-9", "set-10"]) {
      await expect(cold.apply({ ...write(13), requestId })).rejects.toMatchObject({ code: "RequestMismatch" });
    }
    expect(await cold.pin()).toEqual(end);
    await expect(cold.snapshot({ at: "10" })).rejects.toMatchObject({ code: "BelowFloor" });
    const prefix = await cold.reexecute(sealed.get(record.key)!.slice, record);
    expect(prefix.state).toEqual((await cold.snapshot({ at: "11" })).state);
    const tail = await cold.slice("11", "12", end);
    const bounds = { start: record.end, end };
    expect((await restoreSlice(tail, bounds, cold.kit)).state).toEqual(head.state);
    expect((await cold.reexecute(tail, bounds)).state).toEqual(head.state);
    await cold.apply(write(13));
    expect((await cold.head()).tx).toBe("13");
  } finally {
    sqlite?.db.close();
  }
});

it("refuses pruning on an unadvertised adapter without advancing its floor", async () => {
  const storage = new MemoryStorage();
  Reflect.deleteProperty(storage, "supportsReceiptPruning");
  const { open } = fixture();
  const book = open(storage);
  await book.create({ requestId: "create" });
  await book.apply(write(1));
  await book.seal();
  for (const adapter of [storage, routedStorage(() => storage)]) {
    await expect(open(adapter).compact("1", undefined, { pruneReceiptsBeforeTx: "1" }))
      .rejects.toMatchObject({ code: "CapabilityNotInstalled" });
  }
  expect(await storage.floor(doc)).toBe("0");
  await book.compact("1");
  expect(await storage.floor(doc)).toBe("1");
});

it("only advertises pruning by explicit route contract and rechecks the resolved document", async () => {
  const storage = new MemoryStorage();
  const resolve = vi.fn(async () => storage);
  const routed = routedStorage(resolve);
  const { open } = fixture();
  expect(routed.supportsReceiptPruning).toBe(false);
  await expect(open(routed).compact("1", undefined, { pruneReceiptsBeforeTx: "1" }))
    .rejects.toMatchObject({ code: "CapabilityNotInstalled" });
  expect(resolve).not.toHaveBeenCalled();
  await expect(routed.compact!(doc, "0", checkpoint("1"), digest, { pruneReceiptsBeforeTx: "1" }))
    .rejects.toMatchObject({ code: "CapabilityNotInstalled" });
  const enabled = routedStorage(resolve, { supportsReceiptPruning: true });
  const book = open(enabled);
  await book.create({ requestId: "create" });
  await book.apply(write(1));
  await book.seal("1");
  await book.compact("1", undefined, { pruneReceiptsBeforeTx: "1" });
  expect(await storage.receipt(doc, "create")).toBeNull();
  Reflect.deleteProperty(storage, "supportsReceiptPruning");
  await expect(enabled.compact!(doc, "1", checkpoint("2"), digest, { pruneReceiptsBeforeTx: "2" }))
    .rejects.toMatchObject({ code: "CapabilityNotInstalled" });
});

it("forwards synchronous and asynchronous head evidence per document, without falling back to a revision digest", async () => {
  const storage = new MemoryStorage();
  const { open } = fixture();
  const book = open(storage);
  await book.create({ requestId: "create" });
  const head = storage.headCommitDigest(doc);
  expect(head).toBeTruthy();
  const asyncDigest = vi.fn(async () => digest);
  const routed = routedStorage(async key => key === doc ? storage : Object.assign(new MemoryStorage(), { headCommitDigest: asyncDigest }));
  expect(await routed.headCommitDigest!(doc)).toBe(head);
  expect(await routed.headCommitDigest!("elsewhere")).toBe(digest);
  expect(asyncDigest).toHaveBeenCalledWith("elsewhere");
  const { db, backend } = nodeSqlite();
  const sqlite = new SqliteStorage(backend);
  await sqlite.commit(doc, create);
  expect(await routedStorage(() => sqlite).headCommitDigest!(doc)).toBeNull();
  db.close();
});

it("upgrades a legacy journal only for the canonical legacy parent digest", async () => {
  const { db, backend } = nodeSqlite();
  try {
    const storage = new SqliteStorage(backend);
    const { open } = fixture();
    const commit = storage.commit.bind(storage);
    const spy = vi.spyOn(storage, "commit");
    spy.mockImplementationOnce((doc, proposal) => {
      delete proposal.entry.commit;
      return commit(doc, proposal);
    });
    await open(storage).create({ requestId: "create" });
    expect((await storage.load(doc))?.anchorEntry).toBeUndefined();

    spy.mockImplementationOnce(async (doc, proposal) => {
      const forged = structuredClone(proposal);
      forged.entry.commit!.header.parentCommitDigest = digest;
      expect(await commit(doc, forged)).toEqual({ kind: "conflict", head: proposal.entry.base });
      expect(await storage.receipt(doc, proposal.receipt.requestId)).toBeNull();
      return commit(doc, proposal);
    });
    await open(storage).apply(write(1));
    expect((await storage.range(doc, "0", "1", true))[0]?.commit?.header.parentCommitDigest)
      .toMatch(/^[0-9a-f]{64}$/);

    spy.mockImplementationOnce(async (doc, proposal) => {
      const unsigned = structuredClone(proposal);
      delete unsigned.entry.commit;
      await expect(commit(doc, unsigned)).rejects.toMatchObject({ code: "CorruptHistory" });
      expect(await storage.receipt(doc, proposal.receipt.requestId)).toBeNull();
      return commit(doc, proposal);
    });
    await open(storage).apply(write(2));
    expect((await open(storage).snapshot()).revision.tx).toBe("2");
  } finally {
    db.close();
  }
});

it("assigns one stable identity to a migrated version 2 head", async () => {
  const { db: database, backend } = nodeSqlite();
  using db = database;
  await new SqliteStorage(backend).commit(doc, create);
  db.exec("ALTER TABLE head DROP COLUMN incarnation; UPDATE meta SET value = 2 WHERE key = 'schema_version'");
  const migrated = new SqliteStorage({ ...backend });
  expect(await migrated.load(doc)).toEqual({ checkpoint: create.checkpoint, tail: [], at: create.entry.revision });
  const identity = await migrated.historyIdentity(doc);
  expect(await new SqliteStorage({ ...backend }).historyIdentity(doc)).toBe(identity);
});

it("preserves storage generation when routing over an in-memory adapter", async () => {
  const storage = new MemoryStorage();
  await storage.commit(doc, create);
  const routed = routedStorage(() => storage);
  const identity = await routed.historyIdentity!(doc);
  expect(await routed.historyIdentity!(doc)).toBe(identity);
  storage.importBytes(storage.exportBytes());
  expect(await routed.historyIdentity!(doc)).not.toBe(identity);
});

it("retries rolled-back nested initialization and compacts within one backend transaction", async () => {
  const { db, backend } = nodeSqlite();
  expect(() => transaction(backend, () => {
    new SqliteStorage(backend);
    throw new Error("abort initialization");
  })).toThrow("abort initialization");
  const storage = new SqliteStorage(backend);
  const { open } = fixture();
  const book = open(storage);
  await book.create({ requestId: "create" });
  await book.apply(write(1));
  const view = (await storage.load(doc))!;
  const entry = view.tail.at(-1) ?? view.anchorEntry!;
  const compact = () => storage.compact(doc, "0", { revision: view.at, rows: storage.readRows(doc) }, entry.commit!.commitDigest);
  db.exec(`CREATE TRIGGER fail_retention BEFORE INSERT ON retention BEGIN SELECT RAISE(ABORT, 'failed retention'); END`);
  expect(() => transaction(backend, compact)).toThrow("failed retention");
  expect(await storage.floor(doc)).toBe("0");
  expect((await storage.load(doc, "0"))?.at.tx).toBe("0");
  db.exec("DROP TRIGGER fail_retention");
  const begin = vi.spyOn(backend, "transactionSync");
  await transaction(backend, compact);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(await storage.floor(doc)).toBe("1");
  db.close();
});

it.each(["off", "none", "incremental"])("migrates chunked receipts atomically with vacuum %s", async mode => {
  const { db, backend } = nodeSqlite();
  const { open, archive } = fixture();
  try {
    if (mode !== "none") db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    const book = open(new SqliteStorage(backend));
    await book.create({ requestId: "create" });
    await book.apply(write(1));
    const keep = await book.apply(write(2));
    await book.seal("2");
    const old = await book.storage.receipt(doc, "create");
    const data = new TextEncoder().encode(canonical({ ...old, result: canonical("x".repeat(1_200_000)) }));
    db.exec(`DROP INDEX receipts_by_tx; DROP TABLE pruned_receipts; ALTER TABLE receipts DROP COLUMN tx_key;
      ALTER TABLE head DROP COLUMN incarnation;
      UPDATE meta SET value = 1 WHERE key = 'schema_version'; DELETE FROM receipts WHERE request_id = 'create'`);
    const insert = db.prepare("INSERT INTO receipts (doc, request_id, fingerprint, part, part_count, body) VALUES (?, ?, ?, ?, ?, ?)");
    const chunk = 262144;
    for (let start = 0; start < data.length; start += chunk) {
      insert.run(doc, "create", old!.fingerprint, start / chunk, Math.ceil(data.length / chunk), data.slice(start, start + chunk));
    }
    const exec = vi.spyOn(backend.sql, "exec");
    const migrated = open(new SqliteStorage({ ...backend }, { incrementalVacuum: mode !== "off" }));
    const identity = await migrated.storage.historyIdentity!(doc);
    expect(await new SqliteStorage({ ...backend }).historyIdentity(doc)).toBe(identity);
    const prune = { pruneReceiptsBeforeTx: "2" };
    db.exec(`CREATE TRIGGER rollback_prune BEFORE INSERT ON pruned_receipts WHEN NEW.request_id = 'set-1'
      BEGIN SELECT RAISE(ABORT, 'failed prune'); END`);
    await expect(migrated.compact("2", archive, prune)).rejects.toThrow("failed prune");
    expect(await migrated.storage.floor!(doc)).toBe("0");
    expect((await migrated.storage.receipt(doc, "create"))?.result.length).toBe(1_200_002);
    expect((await migrated.snapshot({ at: "0" })).revision.tx).toBe("0");
    db.exec("DROP TRIGGER rollback_prune");
    db.exec("UPDATE receipts SET tx_key = '00000000000000000000' WHERE request_id = 'set-2'");
    await expect(migrated.compact("2", archive, prune)).rejects.toMatchObject({ code: "CorruptHistory" });
    expect(await migrated.storage.floor!(doc)).toBe("0");
    db.exec("UPDATE receipts SET tx_key = '' WHERE request_id = 'set-2'");
    const pages = () => Number(db.prepare("PRAGMA page_count").get()!.page_count);
    const before = pages();
    await migrated.compact("2", archive, prune);
    expect(db.prepare("SELECT request_id, tx_key FROM receipts").all()).toEqual([{ request_id: "set-2", tx_key: "2".padStart(20, "0") }]);
    expect(await migrated.apply(write(2))).toBe(keep);
    const pragmas = exec.mock.calls.map(([query]) => query).filter(query => query.startsWith("PRAGMA"));
    expect(pragmas).toEqual(mode === "off" ? [] : mode === "none" ? ["PRAGMA auto_vacuum"] :
      ["PRAGMA auto_vacuum", "PRAGMA incremental_vacuum(256)"]);
    if (mode === "incremental") expect(before - pages()).toBe(256);
    else expect(before - pages()).toBe(0);
  } finally {
    db.close();
  }
});
