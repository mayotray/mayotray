import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createCalendar, type CalendarKit, type Edit } from "@mayotray/calendar";
import { assertFact, createFacts, fact, type Snapshot as Facts } from "@mayotray/facts";
import { createTable, type Snapshot as Table } from "@mayotray/table";
import {
  canonical, createDurableHost, createWasmBrainPort, MemoryStorage, parseCanonical, type Ctx, type Row,
} from "@mayotray/host";

const wasm = (url: string) => new WebAssembly.Module(readFileSync(new URL(url)));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const options = {
  doc: "demo", build: "test", tier: "full", actor: "lee", authorize: () => true, sampleContext: () => ctx,
  brain: createWasmBrainPort(wasm(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
};

function rows<S>() {
  return {
    toRows: (state: S) => [{ relation: "state", key: "[]", body: canonical(state) }],
    fromRows: (rows: Row[]) => parseCanonical(rows[0]!.body) as S,
  };
}

it("journals native Table and Facts diffs without manufacturing Sheet changes", async () => {
  const table = createTable(wasm(import.meta.resolve("@mayotray/table/wasm/table.wasm")));
  const tables = createDurableHost({
    ...options, engine: "mayotray.table/1", storage: new MemoryStorage(),
    kit: { ...table, ...rows<Table>(), init: ({ ctx }: { ctx: Ctx }) => table.init({ ctx }) },
  });
  await tables.create({ requestId: "init" });
  const receipt = await tables.apply({
    requestId: "schema", baseTx: "0", edits: [{ op: "createTable", name: "tasks", columns: [] }],
  });
  const diff = (await tables.changesSince({ tx: "0" })).changes[0]!.diff;
  expect(diff.schemas).toHaveLength(1);
  expect(diff).not.toHaveProperty("changedInputs");
  expect(JSON.parse(receipt).value.changes).toEqual(diff);

  const facts = createDurableHost({
    ...options, engine: "mayotray.facts/1", storage: new MemoryStorage(),
    kit: { ...createFacts(wasm(import.meta.resolve("@mayotray/facts/wasm/facts.wasm"))), ...rows<Facts>() },
  });
  await facts.create({ requestId: "init" });
  const asserted = fact("status", "ready");
  await facts.apply({ requestId: "fact", baseTx: "0", edits: [assertFact(asserted)] });
  const change = (await facts.changesSince({ tx: "0" })).changes[0]!.diff;
  expect(change.changedAssertions.added).toEqual([asserted]);
  expect(change).not.toHaveProperty("recomputedDependents");
});

it("uses kit validation and counts for staging, truncation, duplicate receipts and cold changes", async () => {
  const storage = new MemoryStorage();
  const calendar = createCalendar(wasm(import.meta.resolve("@mayotray/calendar/wasm/calendar.wasm")));
  const kit: CalendarKit = {
    ...calendar,
    validateDiff: value => !!value && typeof value === "object" &&
      "changedCalendars" in value && Array.isArray(value.changedCalendars),
    countDiff: diff => diff.changedCalendars.length + diff.changedEvents.length + diff.changedHolidaySets.length,
  };
  const open = () => createDurableHost({ ...options, engine: "mayotray.calendar/1", storage, kit });
  const host = open();
  await host.create({ requestId: "init" });
  const edits: Edit[] = ["ops", "sales"].map(id => ({ op: "createCalendar", calendar: { id, name: id } }));
  const command = { requestId: "teams", baseTx: "0", edits, diffLimit: 1 };
  const receipt = await host.apply(command);
  expect(JSON.parse(receipt).value).toMatchObject({ changes: null, counts: { changes: 2 }, truncated: true });
  expect(await open().apply(command)).toBe(receipt);
  const change = (await open().changesSince({ tx: "0" })).changes[0]!.diff;
  expect(change.changedCalendars).toHaveLength(2);
  expect((await storage.range("demo", "0", "1"))[0]!.diff).toBe(canonical(change));
  const revert = { requestId: "undo", baseTx: "1", tx: "0" };
  const restored = await open().revertTo(revert);
  expect(await open().revertTo(revert)).toBe(restored);
  expect((await open().read()).state.calendars).toEqual([]);

  vi.spyOn(kit, "validateDiff").mockReturnValue(false);
  await expect(open().revertTo(revert)).rejects.toMatchObject({ code: "CorruptHistory" });
  await expect(open().changesSince({ tx: "0" })).rejects.toMatchObject({ code: "CorruptHistory" });
  await expect(host.apply({ ...command, requestId: "again", baseTx: "2" })).rejects.toMatchObject({ code: "EngineProtocol" });
  expect((await host.head()).tx).toBe("2");
});
