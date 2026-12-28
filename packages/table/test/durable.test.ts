import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createDurableTable, createTable, tableWasmUrl } from "@mayotray/table";
import type { DurableKitOptions, Edit } from "@mayotray/table";
import { expect, it } from "vitest";

assert(tableWasmUrl);
const tableModule = new WebAssembly.Module(readFileSync(tableWasmUrl));
const brainUrl = new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"));
const brainModule = new WebAssembly.Module(readFileSync(brainUrl));
const brain = createWasmBrainPort(brainModule);
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "example/table";

const options = (storage = new MemoryStorage()): DurableKitOptions => ({
  doc, storage, actor: "tester", brain, authorize: () => true, sampleContext: () => ctx,
});

it("refuses a different engine module even if it can run under host", () => {
  expect(() => createTable(brainModule)).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
});

it("journals sparse rows, cold-replays receipts, and reverts forward without rewriting history", async () => {
  const storage = new MemoryStorage();
  const table = createDurableTable(tableModule, options(storage));
  await table.create({ requestId: "genesis" });
  const edits: Edit[] = [
    { op: "createTable", name: "todo", columns: [{ name: "title", kind: ["text"], required: true }] },
    { op: "insertRow", table: "todo", id: "a", values: { title: ["text", "initial"] } },
    { op: "defineView", table: "todo", view: { name: "recent", select: ["title"] } },
  ];
  await table.apply({ requestId: "seed", baseTx: "0", edits });
  const command = { requestId: "finish", baseTx: "1", edits: [
    { op: "updateRow", table: "todo", id: "a", patch: { title: ["text", "finished"] } },
  ] } satisfies Parameters<typeof table.apply>[0];
  const receipt = await table.apply(command);
  const result = parseCanonical(receipt);
  expect(result).toMatchObject({ ok: true, value: { tx: "2", counts: { changedInputs: 1, recomputedDependents: 0 } } });
  const detached = MemoryStorage.importBytes(storage.exportBytes());
  const restarted = createDurableTable(tableModule, options(detached));
  expect(await restarted.apply(command)).toBe(receipt);
  expect(await restarted.head()).toMatchObject({ tx: "2", engine: "mayotray.table/1" });
  await expect(restarted.apply({ ...command, baseTx: "2" })).rejects.toMatchObject({ code: "RequestMismatch" });
  await expect(restarted.apply({ ...command, requestId: "stale" })).rejects.toMatchObject({
    code: "Conflict", details: { headTx: "2" },
  });

  const deltas = await detached.range(doc, "1", "2");
  expect(deltas[0]?.patch.map(({ relation, key }) => [relation, key])).toEqual([
    ["meta", "[]"], ["row", '["todo","a"]'],
  ]);
  await restarted.revertTo({ requestId: "restore", baseTx: "2", tx: "1" });
  const initial = { rows: [{ id: "a", cells: [{ column: "title", value: ["text", "initial"] }] }] };
  expect(await restarted.queryView({ table: "todo", name: "recent" })).toEqual({ tx: "3", ...initial });
  expect(await restarted.query({ table: "todo", at: "2" })).toMatchObject({
    tx: "2", rows: [{ cells: [{ value: ["text", "finished"] }] }],
  });
  expect(await restarted.query({ table: "todo", at: "1" })).toEqual({ tx: "1", ...initial });
  const { tx, changes } = await restarted.changesSince({ tx: "1" });
  expect(tx).toBe("3");
  expect(changes).toMatchObject([
    { tx: "2", diff: { baseTx: "1", changedInputs: [{ kind: "row", table: "todo", id: "a" }] } },
    { tx: "3", diff: { baseTx: "2", changedInputs: [{ kind: "row", table: "todo", id: "a" }] } },
  ]);
  await restarted.fork({ requestId: "fork", at: "1", target: "branch" });
  const branch = createDurableTable(tableModule, { ...options(detached), doc: "branch" });
  expect(await branch.queryView({ table: "todo", name: "recent" })).toEqual({ tx: "0", ...initial });
});

it("uses the read authorization boundary even for historical queries", async () => {
  const storage = new MemoryStorage();
  await createDurableTable(tableModule, options(storage)).create({ requestId: "genesis" });
  const restricted = createDurableTable(tableModule, {
    ...options(storage), authorize: ({ action }) => action !== "read",
  });
  expect((await restricted.head()).tx).toBe("0");
  await expect(restricted.query({ table: "todo", at: "0" })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(restricted.queryView({ table: "todo", name: "v" })).rejects.toMatchObject({ code: "Forbidden" });
});
