import { readFileSync } from "node:fs";
import { buildDigest, canonical, compileBuild, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Checkpoint, Doc, Entry, Proposal, Revision, SealedSlice } from "@mayotray/host";
import { runStorageAdapterSuite, type CommitFault, type StorageAdapterFixture } from "@mayotray/host/testing";
import { expect, it, vi } from "vitest";
import { createBrainPort, createSheetKit, createWorkbook } from "../src/index.js";
import type { Cell, Change, Edit, MutationDiff, Snapshot, Tier, Value } from "../src/index.js";
import { loadSheetWasm } from "@mayotray/sheet/node";

const doc = '["tenant","sheet","lost-reply","1"]';
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const a1 = { sheetId: 1, row: 1, col: 1 };
const b1 = { ...a1, col: 2 };
const a = (input: string): Edit => ({ op: "set", ...a1, input });
const b = (input: string): Edit => ({ op: "set", ...b1, input });
const two: Value = ["number", "4000000000000000"];
const three: Value = ["number", "4008000000000000"];
const four: Value = ["number", "4010000000000000"];
const six: Value = ["number", "4018000000000000"];
const formulaHash = "7892bba477c149ba";
const setup = { requestId: "setup", baseTx: "0", edits: [a("2"), b("=A1*2")] };
const command = { requestId: "lost", baseTx: "1", edits: [a("3")] };
const setupInputs: Change[] = [
  { ...a1, before: ["blank"], after: two, formulaHash: null },
  { ...b1, before: ["blank"], after: four, formulaHash },
];
const diff: MutationDiff = {
  v: 1, baseTx: "1", tx: "2",
  changedInputs: [{ ...a1, before: two, after: three, formulaHash: null }],
  recomputedDependents: [{ ...b1, before: four, after: six, formulaHash }],
  sheetsBefore: [{ sheetId: 1, name: "Sheet1" }], sheetsAfter: [{ sheetId: 1, name: "Sheet1" }],
  namesBefore: [], namesAfter: [],
};
const cells: Cell[] = [
  { ...a1, input: "3", kind: "literal", anchor: null, value: three },
  { ...b1, input: "=A1*2", kind: "formula", anchor: null, value: six },
];

function compile(tier: Tier) {
  return new WebAssembly.Module(readFileSync(new URL(`../dist/wasm/${tier}.wasm`, import.meta.url)));
}

it("loads all packaged tiers and accepts bytes in both root clients", async () => {
  const tiers: Tier[] = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
  for (const tier of tiers) expect(createSheetKit(loadSheetWasm(tier)).info().tier).toBe(tier);
  expect(() => loadSheetWasm("../tier0_calc" as Tier)).toThrow(RangeError);

  const book = createWorkbook({ module: loadSheetWasm("tier0_calc"), sampleContext: () => ctx });
  await book.create({ requestId: "create" });
  await book.apply(setup);
  await expect(book.read({ ...b1, height: 1, width: 1 })).resolves.toEqual({ tx: "1", rows: [[four]] });
});

it("forwards measured build enforcement, a historical kit resolver and an archive", async () => {
  const opaque = createWorkbook({ module: compile("tier0_calc"), requireBuild: true, sampleContext: () => ctx });
  await expect(opaque.create({ requestId: "unmeasured" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const calc = compileBuild(readFileSync(new URL("../dist/wasm/tier0_calc.wasm", import.meta.url)));
  const table = compileBuild(readFileSync(new URL("../dist/wasm/tier1_table.wasm", import.meta.url)));
  const storage = new MemoryStorage();
  const options = { storage, doc, requireBuild: true, sampleContext: () => ctx };
  const old = createWorkbook({ ...options, module: calc });
  await old.create({ requestId: "create" });
  const start = await old.pin();
  const archiveEntries = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    put: async (key: string, value: SealedSlice<Snapshot>) => { archiveEntries.set(key, value); },
    get: async (key: string) => archiveEntries.get(key) ?? null,
  };
  const tableKit = createSheetKit(table);
  const resolveKit = vi.fn((digest: string) => digest === start.buildDigest ? old.kit : tableKit);
  const book = createWorkbook({ ...options, module: table, build: "promotion", archive, resolveKit });
  await book.apply(setup);
  const end = await book.pin();
  const slice = await book.slice("0", end.tx, end);
  expect(end.buildDigest).toBe(await buildDigest(table));
  expect(slice.tail[0]?.commit.header.build).toBe("promotion");
  await expect(book.reexecute(slice, { start, end })).resolves.toMatchObject({
    grade: "re-execute", state: (await book.snapshot()).state,
  });
  expect(resolveKit).toHaveBeenCalledWith(start.buildDigest);
  expect(resolveKit).toHaveBeenCalledWith(end.buildDigest);
  const { key } = await book.seal();
  expect((await archive.get(key))?.slice.end).toEqual(end);
});

class FaultyMemory extends MemoryStorage {
  fault: CommitFault | undefined;
  offline = false;

  private interrupt(point: CommitFault) {
    if (this.fault === point) {
      this.fault = undefined;
      this.offline = point === "afterCommit";
      throw new Error(point);
    }
  }

  protected override beforePublish() {
    this.interrupt("duringCommit");
  }

  override async commit(key: Doc, proposal: Proposal) {
    this.interrupt("beforeCommit");
    const decision = await super.commit(key, proposal);
    this.interrupt("afterCommit");
    return decision;
  }
}

async function loseReply() {
  const storage = new FaultyMemory();
  const workbook = createWorkbook({ module: compile("tier0_calc"), doc, storage, sampleContext: () => ctx });
  await workbook.create({ requestId: "create" });
  const first = await workbook.apply(setup);
  expect(parseCanonical(first)).toMatchObject({
    ok: true, value: { tx: "1", changes: { changedInputs: setupInputs, recomputedDependents: [] } },
  });
  const baseline = storage.exportBytes();
  storage.fault = "duringCommit";
  await expect(workbook.apply(command)).rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: "lost" } });
  expect(storage.exportBytes()).toEqual(baseline);
  expect(await storage.receipt(doc, command.requestId)).toBeNull();
  expect(await workbook.read({ ...a1, height: 1, width: 2 })).toStrictEqual({ tx: "1", rows: [[two, four]] });

  const lookup = storage.receipt.bind(storage);
  storage.receipt = async (key, id) => {
    if (storage.offline) throw new Error("Receipt unavailable after lost reply");
    return lookup(key, id);
  };
  storage.fault = "afterCommit";
  await expect(workbook.apply(command)).rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: "lost" } });
  const receipt = await lookup(doc, command.requestId);
  if (!receipt) throw new Error("Commit did not persist a receipt");
  const head = await storage.head(doc);
  expect(receipt.tx).toBe("2");
  expect(receipt.result).toBe(canonical({
    ok: true, value: { ...head, changes: diff, counts: { changedInputs: 1, recomputedDependents: 1 }, truncated: false },
  }));
  return { bytes: storage.exportBytes(), receipt };
}

it("recovers exactly one tx 2 after rollback and a lost reply, with no cold retry calculation or write", async () => {
  const { bytes, receipt } = await loseReply();
  const storage = MemoryStorage.importBytes(bytes);
  const sampleContext = vi.fn(() => ctx);
  const workbook = createWorkbook({ module: compile("tier0_calc"), doc, storage, sampleContext });
  const plan = vi.spyOn(workbook.brain, "plan");
  const calls = [
    sampleContext, vi.spyOn(storage, "commit"), vi.spyOn(storage, "load"), vi.spyOn(storage, "range"),
    ...(["init", "validate", "read", "integrity", "apply", "transition", "fork"] as const)
      .map(method => vi.spyOn(workbook.kit, method)),
  ];
  expect(await workbook.apply(command)).toBe(receipt.result);
  expect(plan).toHaveReturnedWith({ action: "reuse", tx: "2" });
  for (const call of calls) expect(call).not.toHaveBeenCalled();
  expect(storage.exportBytes()).toEqual(bytes);
  expect(await storage.receipt(doc, command.requestId)).toStrictEqual(receipt);
  expect((await workbook.head()).tx).toBe("2");
  const entries = await storage.range(doc, "1", "2");
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ revision: { tx: "2" }, diff: canonical(diff) });
  expect(await workbook.changesSince({ tx: "1" })).toStrictEqual({ tx: "2", changes: [{ tx: "2", diff }] });
  expect((await workbook.snapshot()).state.cells).toStrictEqual(cells);
  expect(await workbook.read({ ...a1, height: 1, width: 2 })).toStrictEqual({ tx: "2", rows: [[three, six]] });
});

function memoryFixture(): Omit<StorageAdapterFixture, "createBrain"> {
  let storage = new FaultyMemory();
  function replace(bytes: Uint8Array) {
    storage = new FaultyMemory();
    storage.importBytes(bytes);
    return storage;
  }
  return {
    get storage() { return storage; },
    reopen: () => replace(storage.exportBytes()),
    inject(fault) { storage.fault = fault; },
    corrupt(key, { kind, tx }) {
      const original = storage.exportBytes();
      const image = parseCanonical(new TextDecoder().decode(original)) as {
        documents: { doc: Doc; head: Revision; checkpoints: Checkpoint[]; entries: Entry[] }[];
      };
      const book = image.documents.find(item => item.doc === key)!;
      const entry = book.entries.find(item => item.revision.tx === tx)!;
      switch (kind) {
        case "checkpoint": book.checkpoints.find(item => item.revision.tx === tx)!.rows[0]!.body = "{}"; break;
        case "beforeImage": entry.patch[0]!.before = "{}"; break;
        case "revisionDigest":
          entry.revision.digest = "0".repeat(64);
          if (book.head.tx === tx) book.head.digest = entry.revision.digest;
          break;
        case "gap": book.entries = book.entries.filter(item => item.revision.tx !== tx); break;
        case "engine": book.head.engine = "mayotray.sheet/2"; break;
      }
      replace(new TextEncoder().encode(canonical(image)));
      return () => { replace(original); };
    },
  };
}

const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const;
it.each(tiers)("runs the complete adapter suite with real %s ports", async initial => {
  await runStorageAdapterSuite(memoryFixture, {
    createPorts(promote) {
      const tier = promote ? tiers[tiers.indexOf(initial) + 1] ?? initial : initial;
      const module = compile(tier);
      const kit = createSheetKit(module);
      expect(kit.info().tier).toBe(tier);
      return { kit, brain: createBrainPort(module), tier, build: "real-sheet" };
    },
    a, b, invalid: { op: "set", ...a1, row: 0, input: "5" }, names: [{ name: "named", formula: "=1" }],
    setupInputs, changedInputs: diff.changedInputs, recomputedDependents: diff.recomputedDependents, cells,
  });
}, 30_000);

it("reopens a tier 0 journal with tier 1 and returns the original snapshot, changes and receipt without writes", async () => {
  const storage = new MemoryStorage();
  const first = createWorkbook({ module: compile("tier0_calc"), doc, storage, sampleContext: () => ctx });
  await first.create({ requestId: "create" });
  const receipt = await first.apply(setup);
  const snapshot = await first.snapshot();
  const changes = await first.changesSince({ tx: "0" });
  const bytes = storage.exportBytes();
  const next = MemoryStorage.importBytes(bytes);
  const commit = vi.spyOn(next, "commit");
  const promoted = createWorkbook({ module: compile("tier1_table"), doc, storage: next });
  expect(promoted.info().tier).toBe("tier1_table");
  expect(await promoted.snapshot()).toStrictEqual(snapshot);
  expect(await promoted.changesSince({ tx: "0" })).toStrictEqual(changes);
  expect(await promoted.apply(setup)).toBe(receipt);
  expect(commit).not.toHaveBeenCalled();
  expect(next.exportBytes()).toEqual(bytes);
  expect(await first.snapshot()).toStrictEqual(snapshot);
});

it("promotes a tier 0 journal through a tier 1 lookup and reopens with finance without rewriting it", async () => {
  const storage = new MemoryStorage();
  const calc = createWorkbook({ module: compile("tier0_calc"), doc, storage, sampleContext: () => ctx });
  await calc.create({ requestId: "create" });
  const original = await calc.apply(setup);
  const table = createWorkbook({ module: compile("tier1_table"), doc, storage, sampleContext: () => ctx });
  const lookup = { requestId: "table", baseTx: "1", edits: [b("=XLOOKUP(A1,{1,2},{3,6})")] };
  const receipt = await table.apply(lookup);
  const snapshot = await table.snapshot();
  const changes = await table.changesSince({ tx: "0" });
  const bytes = storage.exportBytes();
  const next = MemoryStorage.importBytes(bytes);
  const commit = vi.spyOn(next, "commit");
  const promoted = createWorkbook({ module: compile("tier2_finance"), doc, storage: next, sampleContext: () => ctx });
  expect(promoted.info().tier).toBe("tier2_finance");
  expect(await promoted.snapshot()).toStrictEqual(snapshot);
  expect(await promoted.changesSince({ tx: "0" })).toStrictEqual(changes);
  expect(await promoted.read({ ...a1, height: 1, width: 2 })).toStrictEqual({ tx: "2", rows: [[two, six]] });
  expect(await promoted.apply(setup)).toBe(original);
  expect(await promoted.apply(lookup)).toBe(receipt);
  expect(commit).not.toHaveBeenCalled();
  expect(next.exportBytes()).toEqual(bytes);
  expect(await table.snapshot()).toStrictEqual(snapshot);
  await promoted.apply({ requestId: "finance", baseTx: "2", edits: [b("=LET(f,LAMBDA(x,NPV(0,x,4)),f(A1))")] });
  expect(await promoted.read({ ...b1, height: 1, width: 1 })).toStrictEqual({ tx: "3", rows: [[six]] });
  expect(commit).toHaveBeenCalledTimes(1);
});
