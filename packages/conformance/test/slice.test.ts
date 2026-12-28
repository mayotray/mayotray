import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  BacktestRunner, canonical, compileBuild, createDurableHost, MemoryStorage, reexecuteSlice, registerPrebuiltModule, restoreSlice,
  type Entry, type SealedSlice, type SliceArchive, type StorageAdapter, type TxMeta,
} from "@mayotray/host";
import { SqliteStorage, type SqliteBackend } from "@mayotray/cloudflare";
import { createSheetKit, createBrainPort, type Snapshot } from "@mayotray/sheet";

const bytes = readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm")));
const module = compileBuild(bytes);
const kit = createSheetKit(module);
const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const set = (input: string, col = 1) => ({ op: "set" as const, sheetId: 1, row: 1, col, input });
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const doc = "close";
const options = {
  doc, kit, brain: createBrainPort(module), engine: kit.info().engine, tier: kit.info().tier, build: "vanity",
  actor: "operator", sampleContext: () => ctx, authorize: () => true, requireBuild: true,
};
const open = (storage: StorageAdapter, archive?: SliceArchive<Snapshot>) =>
  createDurableHost({ ...options, storage, ...(archive && { archive }) });
const command = (tx: number, input: string, cause: TxMeta["cause"] = "event", col = 1) => ({
  requestId: `tx-${tx}`, baseTx: String(tx - 1), edits: [set(input, col)], txMeta: { cause },
});
async function seed(first: string, storage = new MemoryStorage()) {
  const host = open(storage);
  await host.create({ requestId: "create" });
  await host.apply(command(1, first));
  await host.apply(command(2, "3"));
  return { host, storage, pin: await host.pin() };
}

it("separates state identity from commit identity, hashes loaded bytes, and fails closed for opaque modules", async () => {
  const a = await seed("1");
  const b = await seed("2");
  expect(a.pin.stateDigest).toBe(b.pin.stateDigest);
  expect(a.pin.stateDigest).toBe((await b.host.head()).digest);
  expect(a.pin.commitDigest).not.toBe(b.pin.commitDigest);
  expect(a.pin.buildDigest).toBe(hash(bytes));
  const copy = new Uint8Array(bytes);
  const compiled = compileBuild(copy);
  copy.fill(0);
  const safe = createDurableHost({ ...options, storage: new MemoryStorage(), kit: createSheetKit(compiled) });
  await safe.create({ requestId: "create" });
  expect((await safe.pin()).buildDigest).toBe(hash(bytes));
  const opaque = { ...options, storage: new MemoryStorage(), kit: createSheetKit(new WebAssembly.Module(bytes)) };
  await expect(createDurableHost(opaque).create({ requestId: "create" })).rejects.toThrow("BuildUnavailable");
  const legacy = createDurableHost({ ...opaque, requireBuild: false });
  await legacy.create({ requestId: "legacy" });
  await expect(legacy.pin()).rejects.toThrow("BuildUnavailable");
  await expect(a.host.apply({ ...command(3, "4"), txMeta: { actor: "other" } })).rejects.toThrow("InvalidRequest");
});

it("does not seal or compact a registered prebuilt module without matching archive bytes", async () => {
  const digest = hash(bytes);
  for (const [readBytes, code] of [
    [undefined, "BuildUnavailable"],
    [() => new Uint8Array([0]), "BuildMismatch"],
  ] as const) {
    const module = await registerPrebuiltModule(new WebAssembly.Module(bytes), { digest, ...(readBytes && { readBytes }) });
    const storage = new MemoryStorage();
    const archive: SliceArchive<Snapshot> = { put: vi.fn(async () => {}), get: async () => null };
    const host = createDurableHost({ ...options, kit: createSheetKit(module), storage, archive });
    await host.create({ requestId: "create" });
    await host.apply(command(1, "1"));
    expect((await host.pin()).buildDigest).toBe(digest);
    expect((await host.slice("0")).end.tx).toBe("1");
    await expect(host.seal()).rejects.toMatchObject({ code });
    expect(archive.put).not.toHaveBeenCalled();
    await expect(host.compact("1")).rejects.toMatchObject({ code: "NotSealed" });
    expect(await storage.floor(doc)).toBe("0");
  }
});

it("rejects rewritten bodies and headers during cold reads, changes and external pin verification", async () => {
  const { host, storage, pin } = await seed("1");
  const slice = await host.slice("0", "2", pin);
  const edits: ((entry: Entry) => void)[] = [
    e => e.build = "forged", e => e.tier = "fake", e => e.operation = canonical({ op: "apply", edits: [set("3")] }),
    e => e.context = canonical({ ...ctx, seed: "5" }), e => e.diff = slice.tail[1]!.diff,
    e => e.patch = [], e => e.commit!.header.txMeta.actor = "other",
    e => e.commit!.header.txMeta.cause = "derived", e => e.commit!.header.buildDigest = "0".repeat(64),
    e => e.commit!.header.parentCommitDigest = "0".repeat(64),
  ];
  for (const edit of edits) {
    const changed = structuredClone(slice);
    edit(changed.tail[0]!);
    await expect(restoreSlice(changed, pin, kit)).rejects.toThrow("CorruptHistory");
    const data = JSON.parse(new TextDecoder().decode(storage.exportBytes()));
    edit(data.documents[0].entries[1]);
    const cold = open(MemoryStorage.importBytes(new TextEncoder().encode(canonical(data))));
    await expect(cold.read()).rejects.toThrow("CorruptHistory");
    await expect(cold.changesSince({ tx: "0" })).rejects.toThrow("CorruptHistory");
  }
  const other = await seed("2");
  await expect(restoreSlice(await other.host.slice("0"), pin, kit)).rejects.toThrow("CorruptHistory");
  await expect(host.slice("0", "2", other.pin)).rejects.toThrow("CorruptHistory");
  const forged = structuredClone(slice);
  forged.tail[0]!.commit.header.txMeta.actor = "another";
  let parent = forged.anchor.commit.commitDigest;
  for (const { commit } of forged.tail) {
    commit.header.parentCommitDigest = parent;
    parent = commit.commitDigest = hash(canonical(commit.header));
  }
  forged.end.commitDigest = parent;
  await expect(restoreSlice(forged, pin, kit)).rejects.toThrow("CorruptHistory");
});

it("restores and executes a detached RAND continuation and an out-of-window revert with zero live writes", async () => {
  const { host, storage } = await seed("1");
  await host.apply(command(3, "=RAND()"));
  await host.revertTo({ requestId: "back", baseTx: "3", tx: "1" });
  const before = storage.exportBytes();
  const rand = await host.slice("2", "3");
  const result = await reexecuteSlice(rand, await host.pin("3"), () => kit);
  expect(result.grade).toBe("re-execute");
  expect(result.state.cells[0]?.value).toEqual(["number", "3fee3642c2eef6b7"]);
  expect(result.state).toEqual((await host.read({ at: "3" })).state);
  const slice = await host.slice("2");
  const pin = await host.pin();
  const restore = await restoreSlice(slice, pin, kit);
  expect(restore.grade).toBe("restore");
  expect(restore.state).toEqual((await host.read()).state);
  expect((await reexecuteSlice(slice, pin, () => kit)).state).toEqual(restore.state);
  const wrong = createSheetKit(compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")))));
  await expect(reexecuteSlice(slice, pin, () => wrong)).rejects.toThrow("BuildMismatch");
  expect(storage.exportBytes()).toEqual(before);
});

it("verifies both bounds and resolves each commit by build across a tier promotion", async () => {
  const storage = new MemoryStorage();
  const calc = createSheetKit(compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")))));
  const old = createDurableHost({ ...options, kit: calc, tier: calc.info().tier, storage });
  await old.create({ requestId: "create" });
  const start = await old.pin();
  await old.apply(command(1, "1"));
  const host = open(storage);
  await host.apply(command(2, "2"));
  const end = await host.pin();
  expect(start.buildDigest).not.toBe(end.buildDigest);
  const resolve = (digest: string) => digest === start.buildDigest ? calc : kit;
  const result = await reexecuteSlice(await host.slice("0"), { start, end }, resolve);
  expect(result.state).toEqual((await host.read()).state);
  await expect(BacktestRunner.open(await host.slice("1"), { start, end }, resolve)).rejects.toThrow("CorruptHistory");
  await expect(host.slice("2", "0")).rejects.toThrow("InvalidRequest");
  await expect(host.slice("0", "3")).rejects.toThrow("InvalidRequest");
});

it("authorizes owner operations independently from reading, and will not compact after a lost archive write", async () => {
  const { storage } = await seed("2");
  const archive: SliceArchive<Snapshot> = { put: vi.fn(async () => {}), get: async () => null };
  const reader = createDurableHost({ ...options, storage, archive, authorize: ({ action }) => action === "read" });
  await reader.slice("0", "2");
  await expect(reader.seal()).rejects.toThrow("Forbidden");
  await expect(reader.compact("2")).rejects.toThrow("Forbidden");
  expect(archive.put).not.toHaveBeenCalled();
  const host = open(storage, archive);
  await expect(host.seal()).rejects.toThrow("NotSealed");
  await expect(host.compact("2")).rejects.toThrow("NotSealed");
  expect(await storage.floor(doc)).toBe("0");
});

it("re-decides only after each event, without disclosing future edits, old decisions or outcomes", async () => {
  const storage = new MemoryStorage();
  const host = open(storage);
  await host.create({ requestId: "create" });
  await host.apply(command(1, "10"));
  await host.apply(command(2, "2", "decision", 2));
  await host.apply(command(3, "20"));
  await host.apply(command(4, "999", "decision", 2));
  await host.apply(command(5, "888", "derived", 3));
  await host.apply(command(6, "30"));
  await host.apply({ ...command(7, "777", "decision", 2), txMeta: {
    cause: "decision", outcomeId: "winner", inputTags: { price: "observed" }, reason: "later", evidenceRefs: ["close"],
  } });
  const bytes = storage.exportBytes();
  const slice = await host.slice("2");
  const runner = await BacktestRunner.open(slice, await host.pin(), () => kit);
  const inputs = (state: Snapshot) => state.cells.map(c => Number(c.input));
  expect(inputs(runner.opening())).toEqual([10, 2]);
  runner.opening().cells.length = 0;
  slice.tail.length = 0;
  const seen: number[][] = [];
  const result = await runner.run(function (state) {
    expect(arguments.length).toBe(1);
    seen.push(inputs(state));
    state.cells.length = 0;
    return [set(String(seen.length * 2 + 2), 2)];
  });
  expect(seen).toEqual([[20, 2], [30, 4]]);
  expect(inputs(result.state)).toEqual([30, 6]);
  expect(result.grade).toBe("re-decide");
  expect(storage.exportBytes()).toEqual(bytes);
});

function sqlite() {
  const db = new DatabaseSync(":memory:");
  const backend: SqliteBackend = {
    sql: {
      exec<T>(query: string, ...args: (ArrayBuffer | string | number | null)[]) {
        return db.prepare(query).all(...args.map(x => x instanceof ArrayBuffer ? new Uint8Array(x) : x))
          .map(row => row.body instanceof Uint8Array ? { ...row, body: row.body.slice().buffer } : row) as T[];
      },
    },
    transactionSync<T>(fn: () => T) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { reopen: () => new SqliteStorage(backend), close: () => db.close() };
}

it.each(["memory", "sqlite"])("seals and verifies a prefix before atomic compaction on %s", async kind => {
  const backend = kind === "sqlite" ? sqlite() : undefined;
  const storage = backend?.reopen() ?? new MemoryStorage();
  const cold = new Map<string, SealedSlice<Snapshot>>();
  const archive: SliceArchive<Snapshot> = {
    put: vi.fn(async (key, value) => { cold.set(key, value); }),
    get: async key => cold.get(key) ?? null,
  };
  try {
    const host = open(storage, archive);
    await host.create({ requestId: "create" });
    await host.apply(command(1, "1"));
    const receipt = await host.apply(command(2, "2"));
    await host.apply(command(3, "=RAND()"));
    const snapshot = await host.read();
    await expect(host.compact("2")).rejects.toThrow("NotSealed");
    await host.slice("1", "3");
    expect(archive.put).not.toHaveBeenCalled();
    const { key, end } = await host.seal("2");
    await expect(host.compact("1")).rejects.toThrow("NotSealed");
    const record = cold.get(key)!;
    const build = record.builds[end.buildDigest]!;
    build[0] = 1;
    await expect(host.compact("2")).rejects.toThrow("BuildMismatch");
    build[0] = 0;
    expect(await storage.floor(doc)).toBe("0");
    expect(await host.compact("2")).toEqual(end);
    const reopened = backend?.reopen() ?? MemoryStorage.importBytes((storage as MemoryStorage).exportBytes());
    const reader = open(reopened, archive);
    expect(await reader.read()).toEqual(snapshot);
    expect(await reader.pin("2")).toEqual(end);
    await expect(reader.read({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor", details: { floor: "2" } });
    await expect(reader.changesSince({ tx: "1" })).rejects.toThrow("BelowFloor");
    await expect(reader.slice("0", "2")).rejects.toThrow("BelowFloor");
    expect(await reader.apply(command(2, "2"))).toBe(receipt);
    await reader.apply(command(4, "4"));
    const replay = await reexecuteSlice(record.slice, end, digest => createSheetKit(compileBuild(record.builds[digest]!)));
    expect(replay.state).toEqual((await reader.read({ at: "2" })).state);
    await reader.seal();
    await reader.compact("4");
    expect((await reader.read()).revision.tx).toBe("4");
  } finally {
    backend?.close();
  }
});
