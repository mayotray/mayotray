import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createBrain } from "@mayotray/brain";
import { compileBuild, createDurableHost } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";
import { loadBrainWasm as oldBrain } from "mayotray-brain-030/node";
import { createSqliteStore as oldStore } from "mayotray-host-030/sqlite";
import { createWorkbook as oldWorkbook } from "mayotray-sheet-030";
import { loadSheetWasm as oldSheet } from "mayotray-sheet-030/node";
import { command, doc, options } from "./sqlite-fixture.js";

const create = { requestId: "create" };
const first = command("0", "42");
const sheetBytes = oldSheet("tier0_calc");

async function writeUndatedJournal(path: string) {
  using storage = oldStore({ path });
  const book = oldWorkbook({
    wasm: sheetBytes, storage, doc, actor: options.actor, sampleContext: options.sampleContext, requireBuild: true,
  });
  const created = await book.create(create);
  const applied = await book.apply(first);
  return { created, applied, start: await book.pin("0"), end: await book.pin(), snapshot: await book.snapshot() };
}

it.each([
  ["standalone Brain", createBrain({ wasm: oldBrain() })],
  ["embedded Sheet", createBrainPort({ wasm: sheetBytes })],
] as const)("refuses dated create and fork before CAS with the 0.3.0 %s guest", async (_, port) => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "mayotray-time-"));
  const path = join(dir.path, "journal.sqlite");
  const source = await writeUndatedJournal(path);
  using storage = createSqliteStore({ path });
  const commit = vi.spyOn(storage, "commit");
  const verify = vi.fn(port.verify);
  const brain = { ...port, verify };
  const base = { ...options, storage, sampleRecordedAtMs: () => "17" };
  const fork = { requestId: "fork", at: "1", target: "branch" };
  const incompatible = createDurableHost({ ...base, brain });
  expect(await incompatible.read()).toEqual(source.snapshot);
  await expect(createDurableHost({ ...base, brain, doc: "new" }).create(create))
    .rejects.toMatchObject({ code: "InvalidRequest" });
  const genesis = verify.mock.lastCall![0];
  await expect(incompatible.fork(fork)).rejects.toMatchObject({ code: "InvalidRequest" });
  const branch = verify.mock.lastCall![0];
  expect(commit).not.toHaveBeenCalled();
  for (const table of ["documents", "journal", "receipts", "rows", "checkpoints"]) {
    expect(storage.database.prepare(`SELECT doc FROM mayotray_${table} WHERE doc <> ?`).all(doc)).toEqual([]);
  }
  expect(await incompatible.pin()).toEqual(source.end);

  await createDurableHost({ ...base, doc: "new" }).create(create);
  await createDurableHost(base).fork(fork);
  for (const [target, request] of [["new", genesis], ["branch", branch]] as const) {
    const cold = createDurableHost({ ...base, doc: target });
    const { revision } = await cold.read();
    const stamped = { ...revision, recordedAtMs: "17" };
    expect(request).toEqual({ start: stamped, links: [], end: stamped });
    expect(await cold.readAtTime("17")).toMatchObject({ revision, recordedAtMs: "17" });
  }
});

it("reopens a 0.3.0 SQLite journal, reuses receipts and replays across the first dated append", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "mayotray-time-"));
  const path = join(dir.path, "journal.sqlite");
  const old = await writeUndatedJournal(path);
  const sampleRecordedAtMs = vi.fn(() => "50");
  const second = command("1", "43");
  {
    using storage = createSqliteStore({ path });
    const host = createDurableHost({ ...options, storage, sampleRecordedAtMs });
    expect(await host.read()).toEqual(old.snapshot);
    expect(await host.pin("0")).toEqual(old.start);
    expect(await host.pin()).toEqual(old.end);
    expect(await host.recording()).toMatchObject({ recordedAtMs: null, observedAtMs: null });
    await expect(host.readAtTime("50")).rejects.toMatchObject({ code: "TimeUnavailable" });
    expect(await host.create(create)).toBe(old.created);
    expect(await host.apply(first)).toBe(old.applied);
    expect(sampleRecordedAtMs).not.toHaveBeenCalled();
    const result = await host.apply(second);
    expect(await host.apply(second)).toBe(result);
    expect(sampleRecordedAtMs).toHaveBeenCalledTimes(1);
  }
  using storage = createSqliteStore({ path });
  const previous = createSheetKit(compileBuild(sheetBytes));
  const host = createDurableHost({
    ...options, storage, resolveKit: digest => digest === old.start.buildDigest ? previous : options.kit,
  });
  expect(await host.read({ at: "1" })).toEqual(old.snapshot);
  expect(await host.pin("1")).toEqual(old.end);
  await expect(host.readAtTime("49")).rejects.toMatchObject({ code: "TimeUnavailable" });
  expect(await host.readAtTime("50")).toMatchObject({ revision: { tx: "2" }, state: { cells: [{ input: "43" }] } });
  const slice = await host.slice("0");
  const bounds = { start: old.start, end: await host.pin() };
  expect((await host.reexecute(slice, bounds)).revision.tx).toBe("2");
});

it("selects the last tied tx after rollback and preserves the actual clock sample on cold reads", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const samples = ["0", "0", "100", "90", "100", "18446744073709551615"];
  const host = createDurableHost({ ...options, storage, sampleRecordedAtMs: () => samples.shift()! });
  await host.create(create);
  for (let i = 0; i < 5; i++) await host.apply(command(String(i), String(i + 1)));
  const cold = createDurableHost({ ...options, storage });
  expect((await cold.readAtTime("0"))?.revision.tx).toBe("1");
  expect((await cold.readAtTime("99"))?.revision.tx).toBe("1");
  expect(await cold.recording("3")).toMatchObject({ recordedAtMs: "100", observedAtMs: "90" });
  expect((await cold.readAtTime("100"))?.revision.tx).toBe("4");
  expect((await cold.readAtTime("18446744073709551614"))?.revision.tx).toBe("4");
  expect((await cold.readAtTime("18446744073709551615"))?.revision.tx).toBe("5");
  for (const cutoff of ["", "-1", "01", "18446744073709551616"]) {
    await expect(cold.readAtTime(cutoff)).rejects.toMatchObject({ code: "InvalidRequest" });
  }
});

it("requires read permission before probing recording evidence or validating the cutoff", async () => {
  using storage = createSqliteStore({ path: ":memory:" });
  const head = vi.spyOn(storage, "head");
  const authorize = vi.fn(() => false);
  const host = createDurableHost({ ...options, storage, authorize });
  for (const probe of [() => host.recording(), () => host.readAtTime("0"), () => host.readAtTime("-1")]) {
    await expect(probe()).rejects.toMatchObject({ code: "Forbidden" });
    expect(authorize).toHaveBeenLastCalledWith({ action: "read", actor: options.actor, doc });
  }
  expect(head).not.toHaveBeenCalled();
});
