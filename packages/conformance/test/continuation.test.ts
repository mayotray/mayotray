import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createLink } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import { canonical, HostError, MemoryStorage, type StorageAdapter } from "@mayotray/host";

const module = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm"))));
const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const cell = { sheetId: 1, row: 1, col: 1 };
const set = (input: string) => ({ op: "set" as const, ...cell, input });
const doc = canonical(["tenant", "sheet", "source", "1"]);

async function seed() {
  const storage = new MemoryStorage();
  const book = createWorkbook({ module, storage, doc, sampleContext: () => ctx });
  await book.create({ requestId: "create" });
  await book.apply({ requestId: "one", baseTx: "0", edits: [set("1")] });
  const first = await book.snapshot();
  await book.apply({ requestId: "two", baseTx: "1", edits: [set("2")] });
  return { book, storage, first, anchor: await book.head() };
}

it("continues a pinned tx 2 at tx 3 with exact RAND bytes and a monotone Link cursor", async () => {
  const { book, storage, anchor } = await seed();
  const input = { edits: [set("=RAND()")], ctx };
  await book.apply({ requestId: "rand", baseTx: "2", ...input });
  const live = await book.snapshot();
  const bytes = storage.exportBytes();
  const sampleContext = vi.fn(() => ctx);
  const cold = createWorkbook({ module, storage, doc, sampleContext });
  const branch = await cold.branchAt(anchor);
  expect(branch.revision).toEqual(anchor);
  expect(branch.diff).toBeNull();
  branch.state.cells.length = 0;
  branch.anchor.tx = "0";
  branch.revision.tx = "1";
  const replay = await branch.withEdits(input);
  expect(replay.anchor).toEqual(anchor);
  expect(replay.revision).toEqual(live.revision);
  expect(canonical(replay.state)).toBe(canonical(live.state));
  expect(replay.state.cells[0]?.value).toEqual(["number", "3fee3642c2eef6b7"]);
  expect(canonical(replay.diff)).toBe((await storage.range(doc, "2", "3"))[0]!.diff);
  const alternative = await branch.withEdits({ edits: [set("4")], ctx });
  expect(alternative.revision.tx).toBe("3");
  expect(alternative.revision.digest).not.toBe(live.revision.digest);
  const next = await replay.withEdits({ edits: [set("5")], ctx });
  expect(next.anchor).toEqual(anchor);
  expect(next.revision.tx).toBe("4");
  expect(sampleContext).not.toHaveBeenCalled();
  expect(storage.exportBytes()).toEqual(bytes);
  await expect(cold.branchAt({ ...anchor, digest: "0".repeat(64) })).rejects.toMatchObject({ code: "Conflict" });
  const denied = createWorkbook({ module, storage, doc, authorize: () => false });
  await expect(denied.branchAt(anchor)).rejects.toMatchObject({ code: "Forbidden" });

  const link = createLink(readFileSync(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"))));
  const endpoint = (doc: string) => ({ doc, element: { sheetCell: cell } });
  const state = link.add(link.init(), {
    id: "copy", mode: "push", enabled: true, transform: "",
    source: endpoint(doc), target: endpoint(canonical(["tenant", "sheet", "target", "1"])),
  });
  const cursor = link.recordDelivery({
    state, linkId: "copy", sourceRev: anchor, outcome: { kind: "applied", targetTx: "7" },
  });
  const delivered = link.recordDelivery({
    state: cursor, linkId: "copy", sourceRev: replay.revision, outcome: { kind: "applied", targetTx: "8" },
  });
  expect(delivered.cursors[0]?.lastApplied).toEqual({ sourceRev: live.revision, targetTx: "8" });
});

it("checks floors before recovery, stops fallback at the anchor and verifies its inclusive header", async () => {
  const { storage, book, first, anchor } = await seed();
  const base = (await storage.range(doc, "0", "1"))[0]!.base;
  const checkpoint = {
    revision: first.revision, rows: book.kit.toRows(first.state), header: { base, revision: first.revision },
  };
  const load = vi.fn(async (key: string, at = anchor.tx) => ({
    checkpoint, tail: await storage.range(key, "1", at), at: at === "1" ? first.revision : anchor,
  }));
  const retained: StorageAdapter = {
    head: key => storage.head(key), receipt: (key, id) => storage.receipt(key, id),
    range: (key, start, end) => storage.range(key, start, end), floor: async () => "1", load,
    commit: async () => { throw new Error("unexpected publication"); },
  };
  const open = () => createWorkbook({ module, storage: retained, doc, sampleContext: () => ctx });
  const reader = open();
  const below = { code: "BelowFloor", details: { floor: "1" } };
  await expect(reader.snapshot({ at: "0" })).rejects.toMatchObject(below);
  await expect(reader.changesSince({ tx: "0" })).rejects.toMatchObject(below);
  await expect(reader.branchAt(base!)).rejects.toMatchObject(below);
  await expect(reader.fork({ requestId: "fork", at: "0", target: "other" })).rejects.toMatchObject(below);
  expect(load).not.toHaveBeenCalled();
  expect(await reader.snapshot({ at: "1" })).toEqual(first);
  expect(await reader.snapshot()).toEqual(await book.snapshot());
  await expect(reader.revertTo({ requestId: "revert", baseTx: "2", tx: "0" })).rejects.toMatchObject(below);
  checkpoint.header.base = null;
  await expect(open().snapshot()).rejects.toMatchObject({ code: "CorruptHistory" });
  checkpoint.header.base = base;
  checkpoint.rows = [];
  load.mockClear();
  await expect(open().snapshot()).rejects.toMatchObject({ code: "CorruptHistory" });
  expect(load).toHaveBeenCalledTimes(1);
});

it("preserves BelowFloor from storage even when retention advances during a read", async () => {
  const { storage, book } = await seed();
  const expired = new HostError("BelowFloor", { floor: "2", sealed: "window" });
  vi.spyOn(storage, "load").mockRejectedValueOnce(expired);
  await expect(book.snapshot({ at: "1" })).rejects.toBe(expired);
  vi.spyOn(storage, "range").mockRejectedValueOnce(expired);
  await expect(book.changesSince({ tx: "1" })).rejects.toBe(expired);
});
