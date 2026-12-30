import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { canonical, createDurableHost, MemoryStorage, type Checkpoint, type Entry, type RevisionEvent,
  type SealedSlice, type SliceArchive, type StorageAdapter } from "@mayotray/host";
import { createSharedHostClient } from "@mayotray/host/client";
import { createSqliteStore, openSqliteDurableHost, type SqliteStore } from "@mayotray/host/sqlite";
import { runStorageAdapterSuite, type CommitFault, type StorageAdapterFixture } from "@mayotray/host/testing";
import type { Snapshot } from "@mayotray/sheet";
import { command, doc, options, set, writes } from "./sqlite-fixture.js";

const worker = fileURLToPath(new URL("./sqlite-fixture.ts", import.meta.url));
const directory = () => mkdtempDisposableSync(join(tmpdir(), "mayotray-host-"));

function fixture(path: string, stores: Set<SqliteStore>): StorageAdapterFixture {
  let fault: CommitFault | undefined;
  function connect() {
    const store = createSqliteStore({ path });
    stores.add(store);
    return store;
  }
  let store = connect();
  const storage: StorageAdapter = {
    head: key => store.head(key),
    load: (key, at) => store.load(key, at),
    range: (key, after, through) => store.range(key, after, through),
    receipt: (key, id) => store.receipt(key, id),
    async commit(key, proposal) {
      const mode = fault;
      fault = undefined;
      if (mode === "beforeCommit") throw new Error("Interrupted before commit");
      if (mode === "duringCommit") {
        store.database.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON mayotray_receipts
          BEGIN SELECT RAISE(ABORT, 'Interrupted before receipt'); END`);
      }
      try {
        const result = await store.commit(key, proposal);
        if (mode === "afterCommit") throw new Error("Lost response");
        return result;
      } finally {
        if (mode === "duringCommit") store.database.exec("DROP TRIGGER interrupt");
      }
    },
  };
  return {
    storage,
    reopen() {
      if (path !== ":memory:") {
        store.close();
        stores.delete(store);
        store = connect();
      }
      return storage;
    },
    createBrain: () => options.brain,
    inject(mode) { fault = mode; },
    corrupt(id, { kind, tx }) {
      const db = store.database;
      const key = tx.padStart(20, "0");
      if (kind === "checkpoint") {
        const text = db.prepare("SELECT checkpoint FROM mayotray_checkpoints WHERE doc=? AND tx_key=?").get(id, key)!.checkpoint as string;
        const checkpoint = JSON.parse(text) as Checkpoint;
        checkpoint.rows[0]!.body = "{}";
        const write = (value: string) => {
          store.database.prepare("UPDATE mayotray_checkpoints SET checkpoint=? WHERE doc=? AND tx_key=?").run(value, id, key);
        };
        write(canonical(checkpoint));
        return () => write(text);
      }
      const text = db.prepare("SELECT entry FROM mayotray_journal WHERE doc=? AND tx_key=?").get(id, key)!.entry as string;
      const entry = JSON.parse(text) as Entry;
      const head = db.prepare("SELECT head FROM mayotray_documents WHERE doc=?").get(id)!.head as string;
      if (kind === "gap") db.prepare("DELETE FROM mayotray_journal WHERE doc=? AND tx_key=?").run(id, key);
      else {
        if (kind === "beforeImage") entry.patch[0]!.before = "{}";
        if (kind === "revisionDigest") entry.revision.digest = "0".repeat(64);
        if (kind === "engine") entry.revision.engine = "mayotray.sheet/2";
        db.prepare("UPDATE mayotray_journal SET entry=? WHERE doc=? AND tx_key=?").run(canonical(entry), id, key);
        db.prepare("UPDATE mayotray_documents SET head=? WHERE doc=?").run(canonical(entry.revision), id);
      }
      return () => {
        store.database.prepare("INSERT OR REPLACE INTO mayotray_journal VALUES (?, ?, ?)").run(id, key, text);
        store.database.prepare("UPDATE mayotray_documents SET head=? WHERE doc=?").run(head, id);
      };
    },
  };
}

it.each(["memory", "file"])("passes the storage adapter suite on SQLite (%s)", async mode => {
  using tmp = directory();
  const stores = new Set<SqliteStore>();
  let id = 0;
  try {
    await runStorageAdapterSuite(() => fixture(mode === "memory" ? ":memory:" : join(tmp.path, `${++id}.sqlite`), stores));
  } finally {
    for (const store of stores) store.close();
  }
}, 30_000);

it("configures durability, busy waiting, foreign keys and idempotent disposal", () => {
  using tmp = directory();
  const path = join(tmp.path, "book.sqlite");
  using store = createSqliteStore({ path });
  const db = store.database;
  expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(db.prepare("PRAGMA synchronous").get()?.synchronous).toBe(2);
  expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
  store.close();
  expect(db.isOpen).toBe(false);
  using memory = createSqliteStore({ path: ":memory:", busyTimeoutMs: 12 });
  expect(memory.database.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(12);
  for (const busyTimeoutMs of [-1, 1.5, NaN, 2 ** 31]) {
    expect(() => createSqliteStore({ path, busyTimeoutMs })).toThrow("InvalidRequest");
  }
});

it("serializes two real writers, replays every receipt and polls the journal from a third connection", async () => {
  using tmp = directory();
  const path = join(tmp.path, "book.sqlite");
  const children = ["left", "right"].map(actor => fork(worker, [path, actor], { execArgv: [] }));
  try {
    const results = children.map(async child => {
      const [code] = await once(child, "exit");
      expect(code).toBe(0);
    });
    async function barrier(stage: string, start?: string) {
      const messages = children.map(async child => (await once(child, "message"))[0]);
      if (start) for (const child of children) child.send(start);
      expect(await Promise.race([Promise.all(messages), ...results])).toEqual([stage, stage]);
    }
    await barrier("opening");
    await barrier("opened", "open");
    using reader = openSqliteDurableHost({ ...options, path });
    await reader.create({ requestId: "create" });
    const seen: RevisionEvent<unknown>[] = [];
    const feed = reader.subscribe(doc, {}, event => seen.push(event));
    await feed.ready;
    await barrier("ready", "read");
    const counts = children.map(child => once(child, "message"));
    for (const child of children) child.send("start");
    await Promise.all(results);
    const [a, b] = await Promise.all(counts);
    expect(a![0].conflicts + b![0].conflicts).toBeGreaterThan(0);
    await Promise.all([feed.poll(), feed.poll()]);
    feed.unsubscribe();
    expect(seen.map(event => event.type === "revision" && event.tx))
      .toEqual(Array.from({ length: writes * 2 }, (_, i) => String(i + 1)));
    expect(new Set(seen.map(event => event.type === "revision" && event.receiptId)).size).toBe(writes * 2);
    const final = await reader.read();
    expect(final.revision.tx).toBe(String(writes * 2));
    expect(final.state.cells[0]!.input).toBe(String(writes * 2));
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}, 30_000);

it("survives process death before the receipt and recovers an exact reply after commit", async () => {
  using tmp = directory();
  const path = join(tmp.path, "book.sqlite");
  const host = openSqliteDurableHost({ ...options, path });
  await host.create({ requestId: "create" });
  await host.apply(command("0", "5"));
  const before = await host.read();
  host.close();
  function run(mode: string, code: number) {
    const child = spawnSync(process.execPath, [worker, path, mode], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(code);
  }
  run("crash", 71);
  {
    using storage = createSqliteStore({ path });
    const cold = createDurableHost({ ...options, storage });
    expect(await cold.read()).toEqual(before);
    expect(await storage.receipt(doc, "crash")).toBeNull();
    expect(storage.database.prepare("SELECT COUNT(*) AS n FROM mayotray_journal").get()?.n).toBe(2);
  }
  run("lost", 72);
  using storage = createSqliteStore({ path });
  const cold = createDurableHost({ ...options, storage, actor: "lost" });
  const original = (await storage.receipt(doc, "lost"))!;
  expect(await cold.apply(command("1", "17", "lost"))).toBe(original.result);
  expect((await cold.head()).tx).toBe("2");
  expect((await cold.read()).state.cells[0]!.input).toBe("17");
}, 30_000);

it("bridges catch-up to live delivery, ignores retries, and checks lineage and cancellation", async () => {
  const storage = new MemoryStorage();
  const host = createDurableHost({ ...options, storage });
  const writer = createDurableHost({ ...options, storage, actor: "writer" });
  await host.create({ requestId: "create" });
  const sinceRevision = await host.head();
  await writer.apply(command("0", "1"));
  await writer.apply(command("1", "2"));
  const events: RevisionEvent<unknown>[] = [];
  const abort = new AbortController();
  const feed = host.subscribe(doc, { sinceRevision, signal: abort.signal }, async event => {
    events.push(event);
    if (event.type === "revision" && event.tx === "1") {
      await writer.apply(command("2", "3"));
      await writer.apply(command("2", "3"));
    }
  });
  await feed.ready;
  const third = await writer.head();
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({ type: "revision", docId: doc, tx: "1", baseRevision: sinceRevision,
    actor: "writer", diff: { tx: "1", baseTx: "0" } });
  expect(events[1]).toMatchObject({ type: "revision", tx: "2" });
  expect(events[2]).toMatchObject({ type: "revision", tx: "3", revision: third });
  abort.abort();
  await writer.apply(command("3", "4"));
  await feed.poll();
  expect(events).toHaveLength(3);
  for (const wrong of [{ ...third, digest: "0".repeat(64) }, { ...third, tx: "5" }]) {
    const listener = vi.fn();
    const sub = host.subscribe(doc, { sinceRevision: wrong }, listener);
    await sub.ready;
    await sub.poll();
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: "resync_required", docId: doc,
      sinceRevision: wrong, head: await host.head(), floor: "0", reason: "unknown_revision" });
    sub.unsubscribe();
  }
  expect(() => host.subscribe("other", {}, vi.fn())).toThrow("InvalidRequest");
  const denied = createDurableHost({ ...options, storage, authorize: () => false });
  await expect(denied.subscribe(doc, { sinceRevision }, vi.fn()).ready).rejects.toThrow("Forbidden");
});

it("resyncs if compaction overtakes the head sampled for a replay", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const seals = new Map<string, SealedSlice<Snapshot>>();
  const archive: SliceArchive<Snapshot> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  };
  const writer = createDurableHost({ ...options, storage, archive });
  await writer.create({ requestId: "create" });
  const sinceRevision = await writer.head();
  await writer.apply(command("0", "1"));
  const head = vi.fn(storage.head).mockImplementationOnce(async key => {
    const sampled = await storage.head(key);
    await writer.apply(command("1", "2"));
    await writer.seal("2");
    await writer.compact("2");
    return sampled;
  });
  const reader = createDurableHost({ ...options, storage: { ...storage, head } });
  const listener = vi.fn();
  const feed = reader.subscribe(doc, { sinceRevision }, listener);
  await feed.ready;
  expect(listener).toHaveBeenCalledExactlyOnceWith({ type: "resync_required", docId: doc, sinceRevision,
    floor: "2", head: await writer.head(), reason: "compacted" });
  feed.unsubscribe();
});

it("keeps two Sheet views on one subscription through delayed reads, conflicts, compaction and reopen", async () => {
  using tmp = directory();
  const path = join(tmp.path, "book.sqlite");
  const seals = new Map<string, SealedSlice<Snapshot>>();
  const archive: SliceArchive<Snapshot> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  };
  using writer = openSqliteDurableHost({ ...options, actor: "planner", path, archive });
  await writer.create({ requestId: "create" });
  await writer.apply({ requestId: "seed", baseTx: "0", edits: [set("2"), set("=A1*2", 2)] });
  using host = openSqliteDurableHost({ ...options, path });
  const initial = await host.read();
  const read = vi.fn(host.read);
  const raw = vi.fn();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn<typeof host.subscribe>((id, input, listener) => {
    const feed = host.subscribe(id, input, event => { raw(event); listener(event); });
    return { ...feed, unsubscribe() { unsubscribe(); feed.unsubscribe(); } };
  });
  const client = createSharedHostClient({ docId: doc, host: { ...host, read, subscribe } });
  const editor = vi.fn();
  const forecast = vi.fn();
  const leaveEditor = client.subscribeView(editor);
  const leaveForecast = client.subscribeView(forecast);
  await client.poll();
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  const delayed = Promise.withResolvers<typeof initial>();
  read.mockReturnValueOnce(delayed.promise);
  const slow = client.refresh();
  const draft = [set("99")];
  client.setDraft(draft);
  await writer.apply(command("1", "5"));
  await client.poll();
  const latest = await writer.read();
  const conflict = { type: "remote_advance", latestRevision: latest.revision, latestState: latest.state,
    baseRevision: initial.revision, draft };
  expect(editor).toHaveBeenLastCalledWith(conflict);
  expect(forecast).toHaveBeenLastCalledWith(conflict);
  expect(latest.state.cells[1]?.value).toEqual(["number", "4024000000000000"]);
  delayed.resolve(initial);
  await slow;
  expect(client.getSnapshot()?.latestRevision).toEqual(latest.revision);
  await expect(client.commitDraft({ requestId: "stale" })).rejects.toThrow("Conflict");
  expect(client.getSnapshot()?.draft).toEqual(draft);
  await writer.apply(command("2", "7"));
  await writer.apply(command("3", "8"));
  await writer.seal("3");
  await writer.compact("3", archive, { pruneReceiptsBeforeTx: "2" });
  read.mockClear();
  await Promise.all([client.poll(), client.poll()]);
  expect(raw).toHaveBeenLastCalledWith({ type: "resync_required", docId: doc, sinceRevision: latest.revision,
    head: await writer.head(), floor: "3", reason: "compacted" });
  expect(read).toHaveBeenCalledTimes(1);
  expect(client.getSnapshot()).toMatchObject({ latestRevision: { tx: "4" }, draft, baseRevision: initial.revision });
  client.clearDraft();
  client.setDraft([set("11")]);
  await client.commitDraft({ requestId: "save" });
  await client.poll();
  expect(client.getSnapshot()).toMatchObject({ latestRevision: { tx: "5" }, draft: null });
  leaveEditor();
  expect(unsubscribe).not.toHaveBeenCalled();
  leaveForecast();
  expect(unsubscribe).toHaveBeenCalledOnce();
  host.close();
  writer.close();
  using storage = createSqliteStore({ path });
  const reopened = createDurableHost({ ...options, storage });
  expect(await reopened.read()).toEqual({ revision: client.getSnapshot()?.latestRevision, state: client.getSnapshot()?.latestState });
  expect(await storage.floor(doc)).toBe("3");
  expect(await storage.receipt(doc, "seed")).toBeNull();
  await expect(reopened.read({ at: "2" })).rejects.toThrow("BelowFloor");
  await expect(reopened.apply(command("5", "12", "seed"))).rejects.toThrow("RequestMismatch");
  expect(await storage.receipt(doc, "write-2")).not.toBeNull();
});
