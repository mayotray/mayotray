import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { observe } from "../src/build.js";
import { sha256 } from "../src/integrity.js";
import {
  canonical, compileBuild, createDurableHost, HostError, type BaseDiff, type BrainPort,
  MemoryStorage, type Kit, type SealedSlice, type SliceArchive, type StorageAdapter,
} from "../src/index.js";
import { createSqliteStore } from "../src/sqlite.js";

const doc = "counter";
type State = { tx: string };
const build = compileBuild(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const kit: Kit<State, never, BaseDiff> = {
  init() { observe(build); return { state: { tx: "0" } }; },
  validate({ state }) { observe(build); return state; },
  apply({ baseTx }) {
    observe(build);
    const tx = String(BigInt(baseTx) + 1n);
    return { state: { tx }, diff: { v: 1, baseTx, tx } };
  },
  toRows: state => [{ relation: doc, key: "0", body: canonical(state) }],
  fromRows: rows => JSON.parse(rows[0]!.body),
  fork() { throw new Error("unexpected fork"); },
  transition() { throw new Error("unexpected transition"); },
};
const brain: BrainPort = {
  plan({ baseTx, at }) {
    const tx = baseTx === null ? "0" : String(BigInt(baseTx) + 1n);
    return { action: "stage", baseTx, at, tx, checkpoint: BigInt(tx) % 64n === 0n };
  },
  checkRead({ floor, at, head }) {
    if (BigInt(floor) > BigInt(head)) throw new HostError("CorruptHistory");
    if (BigInt(at) < BigInt(floor)) throw new HostError("BelowFloor", { floor });
    return { tx: at };
  },
  window({ after, through }) {
    const count = Number(BigInt(through) - BigInt(after));
    if (count > 1000) throw new HostError("ChangesUnavailable", { reason: "gap" });
    if (count < 0) throw new HostError("InvalidRequest");
    return { after, through, count };
  },
  verify: ({ end }) => end,
  verifyRetained: ({ end }) => end,
};

function open(storage: StorageAdapter, sampleRecordedAtMs: () => string = () => String(Date.now())) {
  const seals = new Map<string, SealedSlice<State>>();
  const archive: SliceArchive<State> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  };
  const host = createDurableHost({
    doc, storage, archive, kit, brain, requireBuild: true, actor: "local", engine: "counter/1", tier: "full",
    build: "test", authorize: () => true, sampleRecordedAtMs,
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  });
  return {
    ...host, snapshot: host.read, archive, seals,
    append: (tx: number) => host.apply({ requestId: `apply-${tx}`, baseTx: String(tx - 1), edits: [] }),
  };
}

it("keeps undated history readable without inventing a recording time", async () => {
  const store = new MemoryStorage();
  await open(store).create({ requestId: "create" });
  const data = JSON.parse(new TextDecoder().decode(store.exportBytes()));
  const { commit } = data.documents[0].entries[0];
  delete commit.header.recordedAtMs;
  commit.commitDigest = await sha256(canonical(commit.header));
  store.importBytes(new TextEncoder().encode(canonical(data)));
  const host = open(store, () => "15");
  expect(await host.recording()).toMatchObject({ recordedAtMs: null, observedAtMs: null });
  await host.append(1);
  await expect(host.readAtTime("14")).rejects.toThrow("TimeUnavailable");
  expect((await host.readAtTime("15"))?.revision.tx).toBe("1");
  expect((await host.read({ at: "0" })).state.tx).toBe("0");
});

it.each(["recordedAtMs", "observedAtMs"])("rejects explicit null %s even on a rehashed header", async field => {
  const storage = new MemoryStorage();
  const host = open(storage, () => "10");
  await host.create({ requestId: "create" });
  await host.append(1);
  const data = JSON.parse(new TextDecoder().decode(storage.exportBytes()));
  const { commit } = data.documents[0].entries[1];
  commit.header[field] = null;
  commit.commitDigest = await sha256(canonical(commit.header));
  storage.importBytes(new TextEncoder().encode(canonical(data)));
  await expect(open(storage).recording()).rejects.toMatchObject({ code: "CorruptHistory" });
});

it("checks the predecessor of a checkpoint when verifying across it, not on isolated probes", async () => {
  const storage = new MemoryStorage();
  const host = open(storage, () => "100");
  await host.create({ requestId: "create" });
  for (let i = 1; i <= 62; i++) await host.append(i);
  const divergent = MemoryStorage.importBytes(storage.exportBytes());
  await open(divergent, () => "500").append(63);
  for (let i = 63; i <= 65; i++) await host.append(i);
  expect((await host.readAtTime("100"))?.revision.tx).toBe("65");
  expect((await host.slice("63")).end.tx).toBe("65");

  const data = JSON.parse(new TextDecoder().decode(storage.exportBytes()));
  const [other] = await divergent.range(doc, "62", "63");
  expect(other!.revision).toEqual(data.documents[0].entries[63].revision);
  data.documents[0].entries[63] = other;
  storage.importBytes(new TextEncoder().encode(canonical(data)));
  const cold = open(storage);
  expect((await cold.recording("63")).recordedAtMs).toBe("500");
  expect((await cold.recording("64")).recordedAtMs).toBe("100");
  await expect(cold.changesSince({ tx: "63" })).rejects.toMatchObject({ code: "CorruptHistory" });
  await expect(cold.slice("63")).rejects.toMatchObject({ code: "CorruptHistory" });
});

it("keeps recording time through SQLite recovery, replay and compaction", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const times = ["5", "12", "10", "20"];
  const host = open(storage, () => times.shift()!);
  await host.create({ requestId: "create" });
  for (let i = 1; i <= 3; i++) await host.append(i);
  const slice = await host.slice("0");
  const bounds = { start: await host.pin("0"), end: slice.end };
  expect((await host.reexecute(slice, bounds)).revision.tx).toBe("3");
  slice.tail[1]!.commit.header.recordedAtMs = "13";
  await expect(host.reexecute(slice, bounds)).rejects.toThrow("CorruptHistory");
  await host.sealAndCompactThrough("2");
  const cold = open(storage);
  expect(await cold.recording("2")).toMatchObject({ recordedAtMs: "12", observedAtMs: "10" });
  await expect(cold.readAtTime("11")).rejects.toThrow("BelowFloor");
  await expect(cold.readAtTime("0")).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "2" } });
  expect((await cold.readAtTime("12"))?.revision.tx).toBe("2");
  expect((await cold.readAtTime("19"))?.revision.tx).toBe("2");
  expect((await cold.readAtTime("20"))?.revision.tx).toBe("3");
});

it("adds the recording-time index to an existing SQLite journal and uses it for retained lookups", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "host-"));
  const path = join(dir.path, "journal.sqlite");
  {
    using storage = createSqliteStore({ path });
    const times = ["9", "10", "12", "10"];
    const host = open(storage, () => times.shift()!);
    await host.create({ requestId: "create" });
    for (let i = 1; i <= 3; i++) await host.append(i);
    storage.database.exec("DROP INDEX mayotray_journal_time; ALTER TABLE mayotray_journal DROP COLUMN recorded_at");
  }
  using storage = createSqliteStore({ path });
  const plan = storage.database.prepare(`EXPLAIN QUERY PLAN SELECT tx_key FROM mayotray_journal WHERE doc = ? AND recorded_at <= ?
    AND tx_key BETWEEN ? AND ? ORDER BY recorded_at DESC, tx_key DESC LIMIT 1`).get(doc, "12", "0", "3");
  expect(plan?.detail).toMatch(/USING (?:COVERING )?INDEX mayotray_journal_time/);
  const host = open(storage);
  expect((await host.readAtTime("11"))?.revision.tx).toBe("1");
  expect((await host.readAtTime("12"))?.revision.tx).toBe("3");
});

it("checks both sides of a time lookup even when the chosen revision is a checkpoint", async () => {
  const storage = new MemoryStorage();
  let now = "9";
  const host = open(storage, () => now);
  await host.create({ requestId: "create" });
  for (let tx = 1; tx <= 65; tx++) {
    now = String(9 + tx);
    await host.append(tx);
  }
  const bytes = storage.exportBytes();
  expect((await open(storage).readAtTime("73"))?.revision.tx).toBe("64");
  for (const tx of [63, 65]) {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    const { commit } = data.documents[0].entries[tx];
    commit.header.txMeta.reason = "different commit";
    if (tx === 63) commit.commitDigest = await sha256(canonical(commit.header));
    storage.importBytes(new TextEncoder().encode(canonical(data)));
    await expect(open(storage).readAtTime("73")).rejects.toMatchObject({ code: "CorruptHistory" });
  }
});

it("holds the sampled head when an equal-time commit arrives during an indexed lookup", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const writer = open(storage, () => "10");
  await writer.create({ requestId: "create" });
  await writer.append(1);
  const reader = open({ ...storage,
    async timeWindow(...args) {
      await writer.append(2);
      return storage.timeWindow!(...args);
    },
  });
  expect((await reader.readAtTime("10"))?.revision.tx).toBe("1");
  expect((await writer.readAtTime("10"))?.revision.tx).toBe("2");
});

it.each(["index", "legacy"])("restarts a %s time lookup when compaction raises the floor but not the head", async mode => {
  using storage = createSqliteStore({ path: ":memory:" });
  let now = 10;
  const writer = open(storage, () => String(now));
  await writer.create({ requestId: "create" });
  for (let tx = 1; tx <= 5; tx++) {
    now++;
    await writer.append(tx);
  }
  const compact = () => writer.sealAndCompactThrough("4");
  const adapter: StorageAdapter = {
    ...storage,
    ...(mode === "index" ? {
      timeWindow: vi.fn(storage.timeWindow!).mockImplementationOnce(async (...args) => {
        await compact();
        return storage.timeWindow!(...args);
      }),
    } : {
      load: vi.fn(storage.load).mockImplementationOnce(async (...args) => {
        await compact();
        return storage.load(...args);
      }),
    }),
  };
  if (mode === "legacy") delete adapter.timeWindow;
  const reader = open(adapter);
  expect(await reader.readAtTime("14")).toMatchObject({ revision: { tx: "4" }, recordedAtMs: "14" });
  expect(await storage.floor(doc)).toBe("4");
  await expect(reader.readAtTime("12")).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "4" } });
});

it("returns a detached zero-tail cut from one verified read", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const writer = open(storage);
  await writer.create({ requestId: "create" });
  await writer.append(1);
  const load = vi.fn(storage.load);
  const reader = open({ ...storage, load });
  const captured = await reader.captureSlice("1");
  expect(load).toHaveBeenCalledExactlyOnceWith(doc, "1");
  expect(captured).toEqual(await writer.slice("1", "1"));
  captured.anchor.commit.header.txMeta.actor = "other";
  captured.anchor.state.tx = "9";
  expect(await reader.captureSlice("1")).toEqual(await writer.slice("1", "1"));
});

it("executes a seal once and refuses changed slice or build bytes on readback before pruning", async () => {
  const apply = vi.spyOn(kit, "apply");
  try {
    const storage = new MemoryStorage();
    const host = open(storage);
    await host.create({ requestId: "create" });
    await host.append(1);
    await host.append(2);
    const { archive } = host;
    const end = await host.pin();
    for (const code of ["CorruptHistory", "BuildMismatch"]) {
      apply.mockClear();
      await expect(host.sealAndCompactThrough("2", {
        put: archive.put,
        async get(key) {
          const sealed = structuredClone((await archive.get(key))!);
          if (code === "CorruptHistory") sealed.slice.tail[0]!.operation = "{}";
          else sealed.builds[end.buildDigest]![0] = 255;
          return sealed;
        },
      })).rejects.toMatchObject({ code });
      expect(apply).toHaveBeenCalledTimes(2);
      expect(await storage.floor(doc)).toBe("0");
    }
    apply.mockClear();
    expect(await host.sealAndCompactThrough("2")).toEqual(end);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(await storage.floor(doc)).toBe("2");
  } finally {
    apply.mockRestore();
  }
});

it("resyncs a subscription opened before creation when another connection prunes genesis", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "host-"));
  const path = join(dir.path, "counter.sqlite");
  using a = createSqliteStore({ path });
  using b = createSqliteStore({ path });
  const reader = open(a);
  const writer = open(b);
  const listener = vi.fn();
  const feed = reader.subscribe(doc, {}, listener);
  await feed.ready;
  await writer.create({ requestId: "create" });
  await writer.append(1);
  await writer.seal("1");
  await writer.compact("1");
  const head = await writer.head();
  await feed.poll();
  await feed.poll();
  expect(listener).toHaveBeenCalledExactlyOnceWith({
    type: "resync_required", docId: doc, sinceRevision: null, floor: "1", head, reason: "compacted",
  });
  await writer.append(2);
  await feed.poll();
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ type: "revision", tx: "2", baseRevision: head }));
  feed.unsubscribe();
});

it("rechecks the floor if compaction races genesis recovery and verifies the new head before resync", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const writer = open(storage);
  const load = vi.fn(storage.load).mockImplementationOnce(async (key, tx) => {
    await writer.append(1);
    await writer.seal("1");
    await writer.compact("1");
    return storage.load(key, tx);
  }).mockImplementationOnce(async (key, tx) => {
    const view = await storage.load(key, tx);
    view!.checkpoint.rows = [];
    return view;
  });
  const listener = vi.fn();
  const feed = open({ ...storage, load }).subscribe(doc, { sinceRevision: null }, listener);
  await feed.ready;
  await writer.create({ requestId: "create" });
  await expect(feed.poll()).rejects.toThrow("CorruptHistory");
  expect(listener).not.toHaveBeenCalled();
  await feed.poll();
  expect(listener).toHaveBeenCalledExactlyOnceWith({
    type: "resync_required", docId: doc, sinceRevision: null, floor: "1", head: await writer.head(), reason: "compacted",
  });
  feed.unsubscribe();
});

it("refreshes an overtaken snapshot but rejects a persistently impossible floor", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "host-"));
  const path = join(dir.path, "counter.sqlite");
  using a = createSqliteStore({ path });
  using b = createSqliteStore({ path });
  const writer = open(b);
  await writer.create({ requestId: "create" });
  const sampled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const head = vi.fn(a.head).mockImplementationOnce(async key => {
    const result = await a.head(key);
    sampled.resolve();
    await resume.promise;
    return result;
  });
  const reader = open({ ...a, head });
  const pending = reader.snapshot();
  await sampled.promise;
  await writer.append(1);
  await writer.seal("1");
  await writer.compact("1");
  resume.resolve();
  expect(await pending).toEqual(await writer.snapshot());
  await expect(reader.snapshot({ at: "0" })).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "1" } });
  await expect(open({ ...a, floor: async () => "2" }).snapshot()).rejects.toThrow("CorruptHistory");
});

it("resamples history bounds when compaction repeatedly overtakes the sampled head", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "host-"));
  const path = join(dir.path, "counter.sqlite");
  using a = createSqliteStore({ path });
  using b = createSqliteStore({ path });
  const writer = open(b);
  await writer.create({ requestId: "create" });
  let next = 1;
  const reader = open({ ...a, floor: async doc => {
    if (next <= 2) {
      const tx = next++;
      await writer.append(tx);
      await writer.seal(String(tx));
      await writer.compact(String(tx));
    }
    return a.floor(doc);
  } });
  const bounds = await reader.historyBounds();
  expect(bounds).toEqual({ doc, head: await writer.head(), floor: "2" });
  await expect(reader.revisionAt(bounds.head.tx)).resolves.toMatchObject({ revision: bounds.head });
  await expect(reader.revisionAt("1")).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "2" } });
  await expect(open({ ...a, floor: async () => "3" }).historyBounds()).rejects.toThrow("CorruptHistory");
});

it("retries the failed delivery before advancing to subsequent revisions", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const writer = open(storage);
  const reader = open({ ...storage });
  await writer.create({ requestId: "create" });
  await writer.append(1);
  await writer.append(2);
  const attempts: string[] = [];
  const delivered: string[] = [];
  const feed = reader.subscribe(doc, {}, async event => {
    if (event.type !== "revision") throw new Error("unexpected gap");
    attempts.push(event.tx);
    if (attempts.length === 1) throw new Error("offline");
    delivered.push(event.tx);
  });
  await feed.ready;
  await writer.append(3);
  await expect(feed.poll()).rejects.toThrow("offline");
  await writer.append(4);
  await feed.poll();
  await feed.poll();
  expect(attempts).toEqual(["3", "3", "4"]);
  expect(delivered).toEqual(["3", "4"]);
  feed.unsubscribe();
});

it("keeps the initial catch-up cursor retryable when its listener throws", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const host = open(storage);
  await host.create({ requestId: "create" });
  const sinceRevision = await host.head();
  await host.append(1);
  const listener = vi.fn().mockRejectedValueOnce(new Error("offline"));
  const feed = host.subscribe(doc, { sinceRevision }, listener);
  await expect(feed.ready).rejects.toThrow("offline");
  await feed.poll();
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener.mock.calls[0]).toEqual(listener.mock.calls[1]);
  feed.unsubscribe();
});

it("pages changes and resumes verified compaction after a failed archive readback", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const host = open(storage);
  await host.create({ requestId: "create" });
  for (let tx = 1; tx <= 1003; tx++) await host.append(tx);
  const end = await host.pin();
  const snapshot = await host.read();
  for (const call of [
    () => host.changesSince({ tx: "0" }), () => host.changesRange({ after: "0", through: end.tx }),
    () => host.seal(end.tx), () => host.compact(end.tx),
  ]) await expect(call()).rejects.toMatchObject({ code: "ChangesUnavailable", details: { reason: "gap" } });
  const page = await host.changesRange({ after: "0", through: "1000" });
  expect(page.tx).toBe("1000");
  expect(page.changes.map(change => change.tx)).toEqual(Array.from({ length: 1000 }, (_, i) => String(i + 1)));
  expect(await host.changesRange({ after: page.tx, through: end.tx })).toEqual(await host.changesSince({ tx: page.tx }));
  for (const through of ["01", "0", "1004"]) {
    await expect(host.changesRange({ after: "1", through })).rejects.toThrow("InvalidRequest");
  }
  await expect(host.sealAndCompactThrough("1004")).rejects.toThrow("InvalidRequest");
  expect(host.seals.size).toBe(0);
  const failing: SliceArchive<State> = {
    ...host.archive,
    async get(key) {
      const sealed = await host.archive.get(key);
      return sealed?.slice.end.tx === end.tx ? null : sealed;
    },
  };
  await expect(host.sealAndCompactThrough(end.tx, failing)).rejects.toThrow("NotSealed");
  expect(await storage.floor(doc)).toBe("1000");
  expect(await host.sealAndCompactThrough(end.tx)).toEqual(end);
  expect([...host.seals.values()].map(({ slice }) =>
    [slice.anchor.commit.header.tx, slice.end.tx, slice.tail.length])).toEqual([["0", "1000", 1000], ["1000", "1003", 3]]);
  expect(await storage.floor(doc)).toBe(end.tx);
  expect(await host.read()).toEqual(snapshot);
  expect(await storage.receipt(doc, "create")).not.toBeNull();
  await expect(host.read({ at: "1000" })).rejects.toThrow("BelowFloor");
}, 30_000);
