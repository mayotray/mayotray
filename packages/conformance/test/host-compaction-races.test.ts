import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { SqliteStorage } from "@mayotray/cloudflare";
import { compileBuild, createKvSliceArchive, createKvStorage, MemoryStorage, type StorageAdapter } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createMemoryKV } from "@mayotray/kv";
import { createSqliteKV } from "@mayotray/kv/sqlite";
import { createDurableTimeTravel, type Clock, type TimeTravelStore } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { expect, it, vi } from "vitest";
import { cloudflareBackend } from "./cloudflare-backend.js";

const wasm = compileBuild(loadTimetravelWasm());
const brain = createBrain({ wasm: loadBrainWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "clock";
const origin = { clockId: doc, runId: "initial", positionMs: "0", timeZone: "UTC", tzVersion: "2026e" };
const seek = (tx: number, positionMs = String(tx), requestId = `seek-${tx}`) =>
  ({ requestId, expectedStep: String(tx - 1), command: { op: "seek" as const, positionMs } });

function fixture(kind: string) {
  const dir = mkdtempDisposableSync(join(tmpdir(), "mayotray-host-race-"));
  const path = join(dir.path, "state.sqlite");
  const sqlite = kind === "sqlite" ? createSqliteStore({ path }) : undefined;
  const worker = kind === "cloudflare" ? new DatabaseSync(":memory:") : undefined;
  const sqliteKv = kind === "kv-sqlite" ? createSqliteKV({ path }) : undefined;
  const kv = sqliteKv ?? createMemoryKV();
  const storage: StorageAdapter = sqlite ?? (worker ? new SqliteStorage(cloudflareBackend(worker))
    : kind.startsWith("kv-") ? createKvStorage(kv, "clock") : new MemoryStorage());
  const archive = createKvSliceArchive<Clock>(createMemoryKV(), "clock");
  const open = (overrides: Partial<TimeTravelStore> = {}) => createDurableTimeTravel({ wasm, store: {
    doc, actor: "test", brain, storage, archive, authorize: () => true, sampleContext: () => ctx,
    sampleRecordedAtMs: () => "0", ...overrides,
  } });
  const live = open();
  const seed = async (...steps: number[]) => {
    await live.create({ requestId: "init", origin });
    for (const tx of steps) await live.send(seek(tx));
  };
  return { storage, kv, live, open, seed, [Symbol.dispose]() {
    sqlite?.close();
    sqliteKv?.close();
    worker?.close();
    dir.remove();
  } };
}

for (const kind of ["memory", "sqlite", "kv-memory", "kv-sqlite", "cloudflare"]) {
  it(`${kind} returns the stored receipt when compaction passes it during verification`, async () => {
    using f = fixture(kind);
    await f.seed(1);
    const saved = await f.live.send(seek(2));
    await f.live.send(seek(3));
    await f.live.seal("3");
    const floor = f.storage.floor!.bind(f.storage);
    vi.spyOn(f.storage, "floor").mockImplementationOnce(async doc => {
      const observed = await floor(doc);
      await f.live.compact("3");
      return observed;
    });
    expect(await f.open().send(seek(2))).toEqual(saved);
    expect(await floor(doc)).toBe("3");
  });

  it.each([false, true])(`${kind} replans after concurrent commit and compaction (same request: %s)`, async (sameRequest) => {
    using f = fixture(kind);
    await f.seed(1);
    const winner = seek(2);
    const request = sameRequest ? winner : seek(2, "9", "stale");
    const receipt = f.storage.receipt.bind(f.storage);
    vi.spyOn(f.storage, "receipt").mockImplementationOnce(async (...args) => {
      const observed = await receipt(...args);
      await f.live.send(winner);
      await f.live.sealAndCompactThrough("2");
      return observed;
    });

    const staged = f.open().send(request);
    if (sameRequest) await expect(staged).resolves.toMatchObject({ clock: { step: "2", positionMs: "2" } });
    else await expect(staged).rejects.toMatchObject({ code: "Conflict", details: { headTx: "2" } });
    expect(await f.storage.floor!(doc)).toBe("2");
    expect((await f.live.sample()).positionMs).toBe("2");
  });

  it(`${kind} wakes other hosts when a committed response cannot be returned`, async () => {
    using f = fixture(kind);
    await f.seed();
    const received = Promise.withResolvers<string>();
    const feed = f.open().subscribe(doc, { onError: received.reject }, event => {
      if (event.type === "revision") received.resolve(event.tx);
    });
    try {
      await feed.ready;
      const commit = f.storage.commit.bind(f.storage);
      let allowed = true;
      vi.spyOn(f.storage, "commit").mockImplementationOnce(async (...args) => {
        expect((await commit(...args)).kind).toBe("committed");
        allowed = false;
        throw new Error("Commit reply lost");
      });
      const live = f.open({ authorizeOperation: () => allowed });
      await expect(live.send(seek(1))).rejects.toMatchObject({ code: "Forbidden" });
      expect(await f.storage.receipt(doc, "seek-1")).toMatchObject({ tx: "1" });
      await expect(received.promise).resolves.toBe("1");
    } finally {
      feed.unsubscribe();
    }
  });

  it(`${kind} reports checkpoint damage, not a compacted-away retained tx`, async () => {
    using f = fixture(kind);
    await f.seed(1);
    await f.live.seal("1");
    const floor = f.storage.floor!.bind(f.storage);
    const load = f.storage.load.bind(f.storage);
    vi.spyOn(f.storage, "floor").mockImplementationOnce(async doc => {
      const observed = await floor(doc);
      await f.live.compact("1");
      vi.spyOn(f.storage, "load").mockImplementation(async (...args) => {
        const view = await load(...args);
        if (view?.checkpoint.revision.tx === "1") view.checkpoint.rows[0]!.body = "{}";
        return view;
      });
      return observed;
    });
    await expect(f.open().read({ at: "1" })).rejects.toMatchObject({ code: "CorruptHistory" });
    expect(await floor(doc)).toBe("1");
    await expect(f.open().read({ at: "0" })).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "1" } });
  });
}

it("recovers a retained revision when compaction passes a verified fallback checkpoint", async () => {
  using f = fixture("memory");
  await f.seed(...Array.from({ length: 64 }, (_, i) => i + 1));
  const expected = await f.live.read();
  await f.live.seal("1");
  const load = f.storage.load.bind(f.storage);
  vi.spyOn(f.storage, "load").mockImplementationOnce(async (...args) => {
    const view = (await load(...args))!;
    expect(view.checkpoint.revision.tx).toBe("64");
    view.checkpoint.rows[0]!.body = "{}";
    return view;
  }).mockImplementationOnce(async (...args) => {
    const view = (await load(...args))!;
    expect(view.checkpoint.revision.tx).toBe("0");
    await f.live.compact("1");
    return view;
  });
  await expect(f.open().read({ at: "64" })).resolves.toEqual(expected);
  expect(await f.storage.floor!(doc)).toBe("1");
});

for (const kind of ["kv-memory", "kv-sqlite"]) {
  it.each([false, true])(`${kind} retries compaction CAS without ignoring a changed floor (%s)`, async (movesFloor) => {
    using f = fixture(kind);
    await f.seed(1, 2);
    await f.live.seal("1");
    const commit = f.kv.commit.bind(f.kv);
    vi.spyOn(f.kv, "commit").mockImplementationOnce(async (...args) => {
      if (movesFloor) await f.live.sealAndCompactThrough("2");
      else await f.live.send(seek(3));
      const result = await commit(...args);
      expect(result).toBe("conflict");
      return result;
    });
    const attempt = f.open().compact("1");
    if (movesFloor) await expect(attempt).rejects.toMatchObject({ code: "Conflict" });
    else await expect(attempt).resolves.toMatchObject({ tx: "1" });
    expect(await f.storage.floor!(doc)).toBe(movesFloor ? "2" : "1");
    expect((await f.live.sample()).step).toBe(movesFloor ? "2" : "3");
  });
}
