import { readFileSync } from "node:fs";
import { buildDigest, compileBuild, createWasmBrainPort, encodeSortableKey, MemoryStorage } from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableSql } from "@mayotray/sql";
import type { DurableKitOptions, Edit, Snapshot } from "@mayotray/sql";
import { loadSqlWasm } from "@mayotray/sql/node";
import { expect, it, vi } from "vitest";

const bytes = loadSqlWasm();
const wasm = new WebAssembly.Module(bytes);
const brainAsset = new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"));
const brain = createWasmBrainPort(new WebAssembly.Module(readFileSync(brainAsset)));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const base = { brain, actor: "tester", authorize: () => true, sampleContext: () => ctx };
const sql = "SELECT label FROM items ORDER BY label";
const row = (id: string, value: string) => ({ id, values: [{ kind: "text", value } as const] });
const seed: Edit = { op: "putTable", table: {
  name: "items", columns: [{ name: "label", type: "text" }], rows: [row("a", "apple"), row("b", "berry")],
} };
const edit: Edit = { op: "upsert", table: "items", row: row("b", "banana") };

it("cold-replays sparse row updates, plans a Link delivery, forks and reverts without rewriting history", async () => {
  let storage = new MemoryStorage();
  const open = (doc: string) => createDurableSql({ wasm, store: { ...base, doc, storage } });
  const db = open("catalog");
  await db.create({ requestId: "create" });
  const command = { requestId: "seed", baseTx: "0", edits: [seed] };
  const receipt = await db.apply(command);
  const { state } = await db.snapshot();
  const initial = await db.query({ sql });
  await db.apply({ requestId: "update", baseTx: "1", edits: [edit] });
  const entry = (await storage.range("catalog", "1", "2"))[0];
  expect(entry?.patch.map(({ relation, key }) => [relation, key])).toEqual([
    ["meta", "[]"], ["table_row", encodeSortableKey([{ kind: "str", value: "items" }, { kind: "str", value: "b" }])],
  ]);
  const { changes } = await db.changesSince({ tx: "1" });
  const link = createLink({ wasm: loadLinkWasm() });
  const registry = link.add(link.init(), {
    id: "labels", source: { doc: "catalog", element: { named: { namespace: "mayotray.sql", key: "row/items/b" } } },
    target: { doc: "summary", element: { named: { namespace: "mayotray.sql", key: "row/output/b" } } },
    enabled: true, mode: "push", transform: "",
  });
  const plan = link.plan({
    state: registry, sourceDoc: "catalog", sourceRev: (await db.snapshot()).revision,
    changes: changes[0]!.diff.changedInputs,
  });
  expect(plan.deliveries.map(d => d.link.id)).toEqual(["labels"]);
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open("catalog");
  expect(await cold.apply(command)).toBe(receipt);
  expect(await cold.query({ sql, at: "1" })).toEqual(initial);
  expect((await cold.explain({ sql, at: "1" })).tx).toBe("1");
  expect((await cold.query({ sql })).rows[1]).toEqual(row("b", "banana").values);
  await cold.fork({ requestId: "fork", target: "copy", at: "1" });
  expect((await open("copy").snapshot()).state).toEqual({ ...state, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect(await cold.query({ sql })).toEqual({ ...initial, tx: "3" });
});

it("forwards strict build enforcement, the archive and historical resolver for detached reexecution", async () => {
  const doc = "strict";
  const storage = new MemoryStorage();
  let forbidRead = false;
  const options: DurableKitOptions = {
    ...base, doc, storage, build: "verified-sql-build", requireBuild: true,
    authorize: ({ action }) => action !== "read" || !forbidRead,
  };
  const opaque = createDurableSql({ wasm, store: options });
  await expect(opaque.create({ requestId: "unmeasured" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  expect(await storage.head(doc)).toBeNull();
  const verified = compileBuild(bytes);
  const archives = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    put: async (key: string, value: SealedSlice<Snapshot>) => { archives.set(key, value); },
    get: async (key: string) => archives.get(key) ?? null,
  };
  const { kit } = createDurableSql({ wasm: verified, store: options });
  const resolveKit = vi.fn(() => kit);
  const durable = createDurableSql({ wasm: verified, store: { ...options, archive, resolveKit } });
  await durable.create({ requestId: "create" });
  const start = await durable.pin();
  await durable.apply({ requestId: "seed", baseTx: "0", edits: [seed] });
  const { state, revision } = await durable.snapshot();
  const branch = await durable.branchAt(revision);
  const speculative = await branch.withEdits({ edits: [edit], ctx });
  expect(speculative.state.tx).toBe("2");
  const end = await durable.pin();
  expect(end.tx).toBe("1");
  const slice = await durable.slice("0", end.tx);
  expect(end.buildDigest).toBe(await buildDigest(verified));
  expect(slice.tail[0]?.commit.header).toMatchObject({ build: "verified-sql-build", tier: "full" });
  const { key } = await durable.seal();
  expect((await archive.get(key))?.slice.end).toEqual(end);
  forbidRead = true;
  await expect(durable.query({ sql })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(durable.explain({ sql })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(durable.reexecute(slice, { start, end })).resolves.toMatchObject({ grade: "re-execute", state });
  expect(resolveKit).toHaveBeenCalledWith(end.buildDigest);
});
