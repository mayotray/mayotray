import { createDurableCalendar, type CalendarJournalDiff, type Edit as CalendarEdit, type Snapshot as Calendar } from "@mayotray/calendar";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import {
  buildDigest, compileBuild, createWasmBrainPort, MemoryStorage,
  type BaseDiff, type createDurableHost, type DurableHostOptions, type ResolveKit, type SealedSlice,
} from "@mayotray/host";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableTable, type DurableDiff, type Edit as TableEdit, type Snapshot as Table } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { expect, it } from "vitest";

type Store<S, E, D extends BaseDiff> = Omit<DurableHostOptions<S, E, D, never>, "kit" | "engine" | "tier" | "build">;
type Open<S, E, D extends BaseDiff> = (wasm: WebAssembly.Module, options: Store<S, E, D>) =>
  ReturnType<typeof createDurableHost<S, E, D, never>> & { kit: ReturnType<ResolveKit<S, E, BaseDiff>> };

function testJournal<S, E, D extends BaseDiff>(name: string, bytes: Uint8Array<ArrayBuffer>, open: Open<S, E, D>, edits: E[]) {
  it.each(["same build", "new build"])(`${name} seals, compacts and reopens with a kit resolver (%s)`, async mode => {
    const previousWasm = compileBuild(bytes);
    const liveWasm = mode === "same build"
      ? previousWasm
      : compileBuild(Buffer.concat([bytes, Buffer.from("\x00\x08\x07upgrade")]));
    const previousDigest = (await buildDigest(previousWasm))!;
    const liveDigest = (await buildDigest(liveWasm))!;
    expect(liveDigest === previousDigest).toBe(mode === "same build");
    const storage = new MemoryStorage();
    const seals = new Map<string, SealedSlice<S>>();
    const store: Store<S, E, D> = {
      storage, doc: name, actor: "test", authorize: () => true, requireBuild: true,
      sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
      brain: createWasmBrainPort({ wasm: loadBrainWasm() }),
      archive: {
        put: async (key, seal) => { seals.set(key, seal); },
        get: async key => seals.get(key) ?? null,
      },
    };
    const previous = open(previousWasm, store);
    await previous.create({ requestId: "init" });
    const start = await previous.pin();
    await previous.apply({ requestId: "seed", baseTx: "0", edits });
    expect((await previous.pin()).buildDigest).toBe(previousDigest);

    const kits = new Map([[previousDigest, previous.kit], [liveDigest, open(liveWasm, store).kit]]);
    const resolveKit = ((digest: string) => {
      const kit = kits.get(digest);
      if (!kit) throw new Error(`Missing build ${digest}`);
      return kit;
    }) as ResolveKit<S, E, D>;
    const live = open(liveWasm, { ...store, resolveKit });
    await live.revertTo({ requestId: "revert", baseTx: "1", tx: "0" });
    const end = await live.pin();
    expect(end.buildDigest).toBe(liveDigest);
    const checkpoint = await live.read();
    await live.apply({ requestId: "retained", baseTx: "2", edits });
    const head = await live.pin();
    const latest = await live.read();

    expect(await live.sealAndCompactThrough("2")).toEqual(end);
    expect(seals.size).toBe(1);
    const sealed = [...seals.values()][0]!;
    expect(Object.keys(sealed.builds).sort()).toEqual([...kits.keys()].sort());

    const coldStorage = MemoryStorage.importBytes(storage.exportBytes());
    const reopened = open(liveWasm, { ...store, storage: coldStorage, resolveKit });
    await expect(reopened.read({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
    expect(await reopened.read({ at: "2" })).toEqual(checkpoint);
    expect(await reopened.read()).toEqual(latest);
    expect(await reopened.reexecute(sealed.slice, { start, end })).toEqual({ grade: "re-execute", ...checkpoint });
    expect(await reopened.reexecute(await reopened.slice("2"), { start: end, end: head }))
      .toEqual({ grade: "re-execute", ...latest });
  });
}

testJournal<Calendar, CalendarEdit, CalendarJournalDiff>("calendar", loadCalendarWasm(), createDurableCalendar, [
  { op: "createCalendar", calendar: { id: "team", name: "Team" } },
]);
testJournal<Table, TableEdit, DurableDiff>("table", loadTableWasm(), createDurableTable, [
  { op: "createTable", name: "todo", columns: [{ name: "title", kind: ["text"], required: true }] },
  { op: "insertRow", table: "todo", id: "a", values: { title: ["text", "initial"] } },
]);
