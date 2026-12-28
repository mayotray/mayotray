import { MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it, vi } from "vitest";
import { createWorkbook, type Edit, type Value } from "../src/index.js";
import { packaged } from "./m5/peer.js";

const doc = '["tenant","sheet","promotion","1"]';
const ctx = { clockMs: "1710052200000", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const a1 = { sheetId: 1, row: 1, col: 1 };
const set = (col: number, input: string): Edit => ({ op: "set", ...a1, col, input });
const steps = [
  { tier: "tier0_calc", edits: [set(1, "2"), set(2, "=SUM(A1,1)")], bits: "4008000000000000" },
  { tier: "tier1_table", edits: [set(3, "=XLOOKUP(B1,{3,4},{6,9})")], bits: "4018000000000000" },
  { tier: "tier2_finance", edits: [set(4, "=LET(f,LAMBDA(x,NPV(0,x,4)),f(C1))")], bits: "4024000000000000" },
  { tier: "tier3_full", edits: [set(5, '=INDIRECT("D"&1)+OFFSET(A1,0,1)')], bits: "402a000000000000" },
];

it("cold-promotes T0 → T1 → T2 → T3 without migrating history or consuming refused requests", async () => {
  let storage = new MemoryStorage();
  let book = createWorkbook({ module: packaged("tier0_calc"), storage, doc, sampleContext: () => ctx });
  const create = { requestId: "create" };
  const genesis = await book.create(create);
  const receipts = new Map<{ requestId: string; baseTx: string; edits: Edit[] }, string>();
  const row: Value[] = [["number", "4000000000000000"]];

  for (const [i, { tier, edits, bits }] of steps.entries()) {
    const command = {
      requestId: `write-${i}`, baseTx: String(i),
      edits: [
        { op: "addSheet" as const, sheetId: 17 + i, name: `Side${i}` },
        { op: "set" as const, ...a1, sheetId: 17 + i, input: String(i + 1) },
        ...edits,
      ],
    };
    if (i > 0) {
      const snapshot = await book.snapshot();
      const changes = await book.changesSince({ tx: "0" });
      const bytes = storage.exportBytes();
      const refused = vi.spyOn(storage, "commit").mockClear();
      await expect(book.apply(command)).rejects.toMatchObject({
        code: "CapabilityNotInstalled", details: { requiredTier: tier, editIndex: 2 },
      });
      expect(refused).not.toHaveBeenCalled();
      expect(await storage.receipt(doc, command.requestId)).toBeNull();
      expect(await book.snapshot()).toStrictEqual(snapshot);
      expect(storage.exportBytes()).toEqual(bytes);

      storage = MemoryStorage.importBytes(bytes);
      const sampleContext = vi.fn(() => ctx);
      const commit = vi.spyOn(storage, "commit");
      const load = vi.spyOn(storage, "load");
      book = createWorkbook({ module: packaged(tier), storage, doc, sampleContext });
      const apply = vi.spyOn(book.kit, "apply");
      expect(book.info().tier).toBe(tier);
      expect(await book.create(create)).toBe(genesis);
      for (const [prior, receipt] of receipts) expect(await book.apply(prior)).toBe(receipt);
      expect(load).not.toHaveBeenCalled();
      expect(await book.snapshot()).toStrictEqual(snapshot);
      expect(await book.changesSince({ tx: "0" })).toStrictEqual(changes);
      expect(await book.read({ ...a1, height: 1, width: row.length })).toStrictEqual({ tx: String(i), rows: [row] });
      expect(apply).not.toHaveBeenCalled();
      expect(sampleContext).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(storage.exportBytes()).toEqual(bytes);
    }

    const receipt = await book.apply(command);
    receipts.set(command, receipt);
    const tx = String(i + 1);
    expect(parseCanonical(receipt)).toMatchObject({ ok: true, value: { tx } });
    expect(await book.apply(command)).toBe(receipt);
    expect(await storage.range(doc, command.baseTx, tx)).toMatchObject([{ tier, revision: { tx } }]);
    row.push(["number", bits]);
    expect(await book.read({ ...a1, height: 1, width: row.length })).toStrictEqual({ tx, rows: [row] });
  }

  const bytes = storage.exportBytes();
  const cold = MemoryStorage.importBytes(bytes);
  const commit = vi.spyOn(cold, "commit");
  const finance = createWorkbook({ module: packaged("tier2_finance"), storage: cold, doc });
  await expect(finance.snapshot()).rejects.toMatchObject({
    code: "CapabilityNotInstalled", details: { requiredTier: "tier3_full" },
  });
  expect(await finance.snapshot({ at: "3" })).toStrictEqual(await book.snapshot({ at: "3" }));
  const full = createWorkbook({ module: packaged("tier3_full"), storage: cold, doc });
  for (const [prior, receipt] of receipts) expect(await full.apply(prior)).toBe(receipt);
  expect(await full.snapshot()).toStrictEqual(await book.snapshot());
  expect(await full.changesSince({ tx: "0" })).toStrictEqual(await book.changesSince({ tx: "0" }));
  expect(commit).not.toHaveBeenCalled();
  expect(cold.exportBytes()).toEqual(bytes);
});

it("rolls back an interrupted T3 publication and retries exactly once across the DST gap", async () => {
  class Interruptible extends MemoryStorage {
    interrupt = false;
    protected override beforePublish() {
      if (this.interrupt) throw new Error("interrupted");
    }
  }
  const storage = new Interruptible();
  const book = createWorkbook({ module: packaged("tier3_full"), storage, doc });
  await book.create({ requestId: "create", ctx });
  await book.apply({
    requestId: "clock", ctx, baseTx: "0", edits: [set(1, '=NOW("America/New_York")'), set(2, "=HOUR(A1)")],
  });
  const hour = { ...a1, col: 2, height: 1, width: 1 };
  expect(await book.read(hour)).toEqual({ tx: "1", rows: [[["number", "3ff0000000000000"]]] });
  const bytes = storage.exportBytes();
  const command = {
    requestId: "spring", baseTx: "1", ctx: { ...ctx, clockMs: "1710055800000" }, edits: [set(3, "=SEQUENCE(2)")],
  };
  storage.interrupt = true;
  await expect(book.apply(command)).rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: "spring" } });
  expect(storage.exportBytes()).toEqual(bytes);
  expect(await storage.receipt(doc, command.requestId)).toBeNull();
  const cold = MemoryStorage.importBytes(storage.exportBytes());
  const commit = vi.spyOn(cold, "commit");
  const retry = createWorkbook({ module: packaged("tier3_full"), storage: cold, doc });
  const receipt = await retry.apply(command);
  expect(await retry.apply(command)).toBe(receipt);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(await retry.read(hour)).toEqual({ tx: "2", rows: [[["number", "4008000000000000"]]] });
  expect((await retry.snapshot()).state.spills).toEqual([{ ...a1, col: 3, height: 2, width: 1 }]);
  expect(await retry.snapshot({ at: "1" })).toStrictEqual(await book.snapshot());
  await retry.undo({ requestId: "undo", baseTx: "2", ctx });
  expect((await retry.snapshot()).state).toStrictEqual({ ...(await book.snapshot()).state, tx: "3", calcTx: "3" });
});
