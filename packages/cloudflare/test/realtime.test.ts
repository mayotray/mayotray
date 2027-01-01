import { readFileSync } from "node:fs";
import { compileBuild, createWasmBrainPort, HostError } from "@mayotray/host";
import type { Entry, Revision, SealedSlice } from "@mayotray/host";
import { createWorkbook } from "@mayotray/sheet";
import type { Snapshot } from "@mayotray/sheet";
import { expect, it, vi } from "vitest";
import { SqliteStorage } from "../src/index.js";
import { committedPatch, PatchRoom, verifiedCatchUp } from "../src/realtime.js";
import { nodeSqlite } from "./node-sqlite.js";

const doc = "board";
const revision = (tx: string): Revision => ({ tx, digest: tx.repeat(64), engine: "test/1" });
const genesis = revision("0");
const first = revision("1");
const second = revision("2");
const entry = (base: Revision, revision: Revision): Entry => ({
  base, revision, build: "test", tier: "test", operation: "{}", context: "null", diff: null,
  patch: [{ relation: "card", key: '"title"', before: '"old"', after: '"new"' }],
});
const receipt = { requestId: "title", fingerprint: "a".repeat(64), tx: "1", result: "{}" };

class Socket {
  readyState = 1;
  frames: unknown[] = [];
  attachment: unknown;
  close = vi.fn(() => { this.readyState = 3; });
  send(frame: string) { this.frames.push(JSON.parse(frame)); }
  serializeAttachment(value: unknown) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return this.attachment; }
}

it("orders reconnect with live writes and never crosses an attachment's revision", async () => {
  const sockets: Socket[] = [];
  const ctx = {
    acceptWebSocket: (socket: Socket) => { sockets.push(socket); },
    getWebSockets: () => sockets,
  };
  const room = new PatchRoom(ctx, doc);
  const connected = new Socket();
  const read = Promise.withResolvers<{ head: Revision; patches: [] }>();
  const connecting = room.connect(connected, genesis, () => read.promise);
  const patch = committedPatch(entry(genesis, first), { kind: "committed", receipt });
  const mutate = vi.fn(async () => ({ result: "applied", patch }));
  const writing = room.commit(mutate);
  expect(mutate).not.toHaveBeenCalled();
  read.resolve({ head: genesis, patches: [] });
  await connecting;
  await expect(writing).resolves.toBe("applied");
  expect(connected.frames).toEqual([
    { type: "ready", revision: genesis },
    { type: "patch", tx: "1", revision: first, rows: [{ relation: "card", key: '"title"', after: '"new"' }] },
  ]);
  expect(committedPatch(entry(genesis, first), { kind: "duplicate", receipt })).toBeNull();

  const stale = new Socket();
  await room.connect(stale, genesis, async () => ({ head: genesis, patches: [] }));
  const broken = new Socket();
  await room.connect(broken, first, async () => ({ head: first, patches: [] }));
  vi.spyOn(broken, "send").mockImplementation(() => { throw Error("disconnected"); });
  const failed = room.commit(async () => { throw Error("commit failed"); });
  const wake = new PatchRoom(ctx, doc);
  await expect(failed).rejects.toThrow("commit failed");
  await expect(room.commit(async () => ({ result: "retry", patch: null }))).resolves.toBe("retry");
  await wake.commit(async () => ({
    result: "applied",
    patch: committedPatch(entry(first, second), { kind: "committed", receipt: { ...receipt, tx: "2" } }),
  }));
  expect(stale.close).toHaveBeenCalledWith(1012, "Reconnect from last applied revision");
  expect(broken.close).toHaveBeenCalledOnce();
  expect(connected.close).not.toHaveBeenCalled();
  expect(connected.frames.at(-1)).toMatchObject({ tx: "2", revision: second });
});

it("bounds catch-up before reading and verifies even a zero-patch reconnect", async () => {
  const range = vi.fn(async () => []);
  const storage = { head: async () => second, range };
  const brain = { verify: vi.fn(() => ({ tx: "2" })) };
  await expect(verifiedCatchUp(storage, brain, doc, genesis, 1)).rejects.toMatchObject({ code: "ResyncRequired" });
  expect(range).not.toHaveBeenCalled();
  expect(brain.verify).not.toHaveBeenCalled();
  await expect(verifiedCatchUp(storage, brain, doc, second)).resolves.toEqual({ head: second, patches: [] });
  expect(brain.verify).toHaveBeenCalledWith({ start: second, links: [], end: second });
  await expect(verifiedCatchUp(storage, brain, doc, first)).rejects.toMatchObject({ code: "CorruptHistory" });
});

it("requires a snapshot for anchors from a different history, without hiding a damaged retained chain", async () => {
  const wasm = (path: string) => readFileSync(new URL(import.meta.resolve(path)));
  const brain = createWasmBrainPort(new WebAssembly.Module(wasm("@mayotray/brain/wasm/mayotray_brain.wasm")));
  const old = { ...first, digest: "f".repeat(64) };
  const storage = { head: async () => second, range: async () => [entry(first, second)] };
  await expect(verifiedCatchUp(storage, brain, doc, old)).rejects.toMatchObject({
    code: "ResyncRequired", details: { head: second },
  });
  await expect(verifiedCatchUp(storage, brain, doc, { ...old, tx: second.tx })).rejects.toMatchObject({
    code: "ResyncRequired", details: { head: second },
  });
  const damaged = { ...storage, range: async () => [entry(first, { ...second, digest: "e".repeat(64) })] };
  await expect(verifiedCatchUp(damaged, brain, doc, old)).rejects.toMatchObject({ code: "CorruptHistory" });
});

it("asks for a resync when SQLite compacted the client's revision away", async () => {
  const wasm = (path: string) => readFileSync(new URL(import.meta.resolve(path)));
  const brain = createWasmBrainPort(new WebAssembly.Module(wasm("@mayotray/brain/wasm/mayotray_brain.wasm")));
  const { db, backend } = nodeSqlite();
  const storage = new SqliteStorage(backend);
  const sealed = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    put: async (key: string, value: SealedSlice<Snapshot>) => { sealed.set(key, value); },
    get: async (key: string) => sealed.get(key) ?? null,
  };
  const book = createWorkbook({
    doc, storage, module: compileBuild(wasm("@mayotray/sheet/wasm/tier0_calc.wasm")), requireBuild: true,
    sampleContext: () => ({ clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" }),
  });
  await book.create({ requestId: "create" });
  const revisions = [storage.readHead(doc)!];
  for (let tx = 0; tx < 6; tx++) {
    await book.apply({ requestId: `write-${tx}`, baseTx: String(tx), edits: [{ sheetId: 1, row: 1, col: 1, op: "set", input: String(tx) }] });
    revisions.push(storage.readHead(doc)!);
  }
  const head = revisions[6]!;
  expect((await verifiedCatchUp(storage, brain, doc, revisions[2]!)).patches).toHaveLength(4);
  const raced = { head: (id: string) => storage.head(id), floor: async () => "0", range: async (id: string, after: string, through: string) => {
    await book.seal("4", archive);
    await book.compact("4", archive);
    return storage.range(id, after, through);
  } };
  const resync = { name: "HostError", code: "ResyncRequired", details: { head } };
  await expect(verifiedCatchUp(raced, brain, doc, revisions[2]!)).rejects.toMatchObject(resync);
  expect(await storage.floor(doc)).toBe("4");
  const range = vi.spyOn(storage, "range");
  for (const stale of revisions.slice(0, 4)) await expect(verifiedCatchUp(storage, brain, doc, stale)).rejects.toMatchObject(resync);
  expect(range).not.toHaveBeenCalled();
  for (const tx of [4, 5, 6]) {
    const { head: reached, patches } = await verifiedCatchUp(storage, brain, doc, revisions[tx]!);
    expect(reached).toEqual(head);
    expect(patches.map(patch => patch.revision)).toEqual(revisions.slice(tx + 1));
  }
  range.mockRejectedValueOnce(new HostError("CorruptHistory"));
  await expect(verifiedCatchUp(storage, brain, doc, revisions[4]!)).rejects.toMatchObject({ code: "CorruptHistory" });
  db.close();
});
