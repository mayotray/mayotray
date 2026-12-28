import { readFileSync } from "node:fs";
import { buildDigest, compileBuild, createWasmBrainPort, encodeSortableKey, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { createDurableSearch } from "@mayotray/search";
import type { DurableKitOptions, Edit, Snapshot } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";
import { expect, it, vi } from "vitest";
import { fromRows, toRows } from "../src/rows.js";

const bytes = loadSearchWasm();
const wasm = new WebAssembly.Module(bytes);
const brainAsset = new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"));
const brain = createWasmBrainPort(new WebAssembly.Module(readFileSync(brainAsset)));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const base = { brain, actor: "tester", authorize: () => true, sampleContext: () => ctx };
const upsert = (id: string, title = "Alpha"): Edit =>
  ({ op: "upsert", document: { id, title, body: "", tags: "", facets: [] } });
const text = { text: "alpha" };

it("cold-replays sparse rows, historical queries, idempotent receipts, fork and revert", async () => {
  let storage = new MemoryStorage();
  const open = (doc: string) => createDurableSearch({ wasm, store: { ...base, doc, storage } });
  const index = open("original");
  await index.create({ requestId: "create" });
  const command = { requestId: "seed", baseTx: "0", edits: [upsert("𐀀"), upsert("\uE000"), upsert("c")] };
  const receipt = await index.apply(command);
  const { state } = await index.snapshot();
  const published = await index.query({ query: text });
  expect(published.hits.map(hit => hit.id)).toEqual(["c", "\uE000", "𐀀"]);
  const changed = await index.apply({ requestId: "edit", baseTx: "1", edits: [upsert("\uE000", "Beta")], diffLimit: 0 });
  expect(parseCanonical(changed)).toMatchObject({
    value: { tx: "2", changes: null, counts: { changedInputs: 1, recomputedDependents: 0 }, truncated: true },
  });
  const entry = (await storage.range("original", "1", "2"))[0];
  expect(entry?.patch.map(({ relation, key }) => [relation, key])).toEqual([
    ["document", encodeSortableKey([{ kind: "str", value: "\uE000" }])], ["meta", "[]"],
  ]);
  expect(await index.changesSince({ tx: "1" })).toMatchObject({
    tx: "2", changes: [{ tx: "2", diff: { changedInputs: [
      { element: { named: { namespace: "mayotray.search", key: "document/\uE000" } } },
    ] } }],
  });
  await expect(index.apply({ requestId: "wrong", baseTx: "1", edits: [upsert("d")] })).rejects.toMatchObject({
    code: "Conflict", details: { headTx: "2" },
  });
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open("original");
  expect(await cold.apply(command)).toBe(receipt);
  expect(await cold.query({ query: text, at: "1" })).toEqual(published);
  expect((await cold.query({ query: text })).hits.map(hit => hit.id)).toEqual(["c", "𐀀"]);
  expect(await cold.snapshot({ at: "1" })).toEqual(await cold.read({ at: "1" }));
  await cold.fork({ requestId: "fork", target: "copy", at: "1" });
  expect((await open("copy").snapshot()).state).toEqual({ ...state, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect(await cold.query({ query: text })).toEqual({ ...published, tx: "3" });
});

it("forwards strict build enforcement, the archive and historical resolver, including detached reexecution", async () => {
  const doc = "strict";
  const storage = new MemoryStorage();
  let forbidRead = false;
  const options: DurableKitOptions = {
    ...base, doc, storage, build: "verified-search-build", requireBuild: true,
    authorize: ({ action }) => action !== "read" || !forbidRead,
  };
  const opaque = createDurableSearch({ wasm, store: options });
  await expect(opaque.create({ requestId: "unmeasured" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  expect(await storage.head(doc)).toBeNull();
  const verified = compileBuild(bytes);
  const archives = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    put: async (key: string, value: SealedSlice<Snapshot>) => { archives.set(key, value); },
    get: async (key: string) => archives.get(key) ?? null,
  };
  const index = createDurableSearch({ wasm: verified, store: options });
  const resolveKit = vi.fn(() => ({ ...index.kit, fromRows, toRows }));
  const durable = createDurableSearch({ wasm: verified, store: { ...options, archive, resolveKit } });
  await durable.create({ requestId: "create" });
  const start = await durable.pin();
  await durable.apply({ requestId: "edit", baseTx: "0", edits: [upsert("a")] });
  const end = await durable.pin();
  const slice = await durable.slice("0", end.tx);
  const { state } = await durable.snapshot();
  expect(end.buildDigest).toBe(await buildDigest(verified));
  expect(slice.tail[0]?.commit.header).toMatchObject({ build: "verified-search-build", tier: "full" });
  const { key } = await durable.seal();
  expect((await archive.get(key))?.slice.end).toEqual(end);
  forbidRead = true;
  await expect(durable.query({ query: text })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(durable.reexecute(slice, { start, end })).resolves.toMatchObject({ grade: "re-execute", state });
  expect(resolveKit).toHaveBeenCalledWith(end.buildDigest);
});
