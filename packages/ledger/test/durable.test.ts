import { readFileSync } from "node:fs";
import { createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createDurableLedger } from "@mayotray/ledger";
import type { DurableKitOptions } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { expect, it } from "vitest";
import { account, ctx, day, line, post, received, returned } from "./fixtures.js";

const wasm = new WebAssembly.Module(loadLedgerWasm());
const brainWasm = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))));
const brain = createWasmBrainPort(brainWasm);
const doc = "ledger/customer";
const store = (storage: MemoryStorage): DurableKitOptions => ({
  doc, actor: "bookkeeper", brain, storage, sampleContext: () => ctx, authorize: () => true,
});

it("rejects a different engine even when the host can instantiate it", () => {
  expect(() => createDurableLedger({ wasm: brainWasm, store: store(new MemoryStorage()) }))
    .toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
});

it("preserves immutable entries, named diffs and the exact retry receipt after cold restart", async () => {
  const storage = new MemoryStorage();
  const live = createDurableLedger({ wasm, store: store(storage) });
  await live.create({ requestId: "open" });
  await live.apply({ requestId: "received", baseTx: "0", edits: received });
  const before = await live.snapshot();
  const command = { requestId: "returned", baseTx: "1", edits: returned };
  const receipt = await live.apply(command);
  const bytes = storage.exportBytes();

  const recovered = MemoryStorage.importBytes(bytes);
  const cold = createDurableLedger({ wasm, store: store(recovered) });
  expect(await cold.apply(command)).toBe(receipt);
  await expect(cold.apply({ ...command, baseTx: "2" })).rejects.toMatchObject({ code: "RequestMismatch" });
  await expect(cold.apply({ ...command, requestId: "stale" })).rejects.toMatchObject({
    code: "Conflict", details: { headTx: "2" },
  });
  expect(await cold.read({ at: "1" })).toEqual(before);
  const current = await cold.read();
  expect(current.revision).toEqual(await live.head());
  expect(current.state.entries.slice(0, 3)).toEqual(before.state.entries);
  expect(await cold.explainBalance({ accountId: "ar", at: "1" })).toMatchObject({ balance: "10006", tx: "1" });
  expect(await cold.explainBalance({ accountId: "ar" })).toMatchObject({ balance: "20012", tx: "2" });
  expect(await cold.accountLedger({ accountId: "cash" })).toMatchObject([
    { entry: { id: "payment" }, reversedBy: "returned" }, { entry: { id: "returned", reverses: "payment" } },
  ]);
  expect(await cold.balanceSheet({ asOfDate: day(22) })).toMatchObject({ tx: "2", totals: [{ assets: "20006" }] });
  expect(await cold.incomeStatement({ fromDate: day(23), toDate: day(23) })).toMatchObject({ totals: [{ netIncome: "6" }] });
  expect(await cold.trialBalance()).toMatchObject({ tx: "2" });

  const [append] = await recovered.range(doc, "1", "2");
  const added = append!.patch.filter(change => change.relation === "entry");
  expect(added.map(change => change.before)).toEqual([null, null, null]);
  expect(added.map(change => parseCanonical(change.after!))).toEqual(current.state.entries.slice(3));
  expect(append!.patch.map(({ relation }) => relation)).toEqual(["entry", "entry", "entry", "meta"]);
  const revision = await cold.changesSince({ tx: "1" });
  expect(revision).toMatchObject({ tx: "2", changes: [{ diff: { baseTx: "1", tx: "2" } }] });
  expect(revision.changes[0]?.diff.recomputedDependents).toContainEqual({
    element: { named: { namespace: "mayotray.ledger", key: "reversedBy/payment" } },
  });

  await expect(cold.revertTo({ requestId: "erase", baseTx: "2", tx: "1" })).rejects.toMatchObject({ code: "AppendOnly" });
  expect(recovered.exportBytes()).toEqual(bytes);
  await cold.fork({ requestId: "fork", at: "1", target: "ledger/branch" });
  const branch = createDurableLedger({ wasm, store: { ...store(recovered), doc: "ledger/branch" } });
  expect((await branch.read()).state).toEqual({ ...before.state, tx: "0" });
  expect(await cold.head()).toEqual(current.revision);
});

it("keeps account identities stable across chart insertions and enforces read authorization", async () => {
  const storage = new MemoryStorage();
  const ledger = createDurableLedger({ wasm, store: store(storage) });
  await ledger.create({ requestId: "open" });
  await ledger.apply({ requestId: "chart", baseTx: "0", edits: [
    account("bank", "asset"), account("sales", "income"),
    post("cash", 3, line("bank", "debit", "1"), line("sales", "credit", "1")),
  ] });
  await ledger.apply({ requestId: "extend", baseTx: "1", edits: [
    account("ar", "asset"), { op: "archiveAccount", accountId: "bank" },
  ] });
  const [delta] = await storage.range(doc, "1", "2");
  expect(delta!.patch.map(({ relation, key }) => [relation, key])).toEqual([
    ["account", '"ar"'], ["account", '"bank"'], ["meta", "[]"],
  ]);
  expect((await ledger.explainBalance({ accountId: "bank" })).account.archivedAt).toBe(1);
  const restricted = createDurableLedger({ wasm, store: {
    ...store(storage), authorize: ({ action }) => action !== "read",
  } });
  expect((await restricted.head()).tx).toBe("2");
  await expect(restricted.explainBalance({ accountId: "bank", at: "1" })).rejects.toMatchObject({ code: "Forbidden" });
  await expect(restricted.trialBalance()).rejects.toMatchObject({ code: "Forbidden" });
});
