import { expect, it } from "vitest";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { createTimeTravel, delivery, drain, execution } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { createWorkbook, type Snapshot } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createCalendar } from "@mayotray/calendar";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { canonical, compileBuild, CutCatalog, MemoryStorage, type SealedSlice } from "@mayotray/host";
import { createDurableTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";

const history = createHistory({ wasm: loadHistoryWasm() });
const wasm = compileBuild(loadSheetWasm("tier0_calc"));
const clockModule = new WebAssembly.Module(loadTimetravelWasm());
const time = createTimeTravel({ wasm: clockModule });
const ms = (date: string) => String(Date.parse(date));
const origin = { clockId: "close", runId: "baseline", positionMs: ms("2024-01-01"),
  timeZone: "UTC", tzVersion: "2026e" };
const edit = (input: string) => ({ op: "set" as const, sheetId: 1, col: 1, row: 1, input });
const amounts = (state: Snapshot) => new Map(state.cells.map(cell => ["North", cell.input]));
const model = time.create(origin);
const sample = execution(model, "7");

function workbook(doc: string, first = "0", storage?: MemoryStorage) {
  let now = first;
  let allowed = true;
  const book = createWorkbook({ wasm, doc, sampleContext: () => sample.ctx,
    sampleRecordedAtMs: () => now, authorize: () => allowed, requireBuild: true, ...(storage && { storage }) });
  return {
    book,
    create: () => book.create({ ...sample, requestId: "create" }),
    revoke: () => { allowed = false; },
    async set(value: string, at: string, clock = model) {
      now = at;
      const baseTx = (await book.head()).tx;
      await book.apply({ ...execution(clock, "7"), requestId: "set-" + baseTx, baseTx, edits: [edit(value)] });
    },
  };
}

it("aligns unrelated sources including zero ties, rollback, future creation, missing permission and exact tx", async () => {
  const a = workbook("a"), b = workbook("b"), later = workbook("c", "9");
  await Promise.all([a.create(), b.create(), later.create()]);
  await a.set("20", "0");
  await a.set("40", "0");
  await a.set("20", "0");
  await b.set("7", "2");
  await b.set("8", "1");
  const sources = [a.book, b.book, later.book];
  expect(await history.align(sources, { recordedAtMs: "2" })).toMatchObject([
    { status: "Found", point: { revision: { tx: "3" } } },
    { status: "Found", point: { revision: { tx: "2" }, recordedAtMs: "2", observedAtMs: "1" } },
    { status: "NotYetCreated" },
  ]);
  expect(await history.at(a.book, { tx: "1" })).toMatchObject({ point: { state: { cells: [{ input: "20" }] } } });
  expect(history.select({ times: ["0", "0", "0", "0"], cutoff: "0" })).toEqual({ count: 4 });
  expect(() => history.select({ times: ["1", "0"], cutoff: "0" })).toThrow("InvalidRequest");
  await expect(history.tag("private", "incomplete", sources, { recordedAtMs: "2" })).rejects.toThrow("NotYetCreated");
  later.revoke();
  expect(await history.align(sources, { recordedAtMs: "2" })).toHaveLength(2);
});

it("pins the caller's sources, selector and assurance before any asynchronous reads", async () => {
  const a = workbook("a"), b = workbook("b");
  await Promise.all([a.create(), b.create()]);
  await a.set("later", "1");
  const sources = [a.book, b.book];
  const query = { recordedAtMs: "0" };
  const claim: { assurance: "captured" | "settled"; proofDigest: string } = { assurance: "settled", proofDigest: "0".repeat(64) };
  const captured = { assurance: "captured" as const };
  const pending = history.tag("snap", "both", sources, query, captured);
  const aligned = history.align(sources, query);
  sources.pop();
  query.recordedAtMs = "1";
  Object.assign(captured, claim);
  await pending;
  expect(await aligned).toMatchObject([
    { doc: "a", point: { revision: { tx: "0" } } }, { doc: "b", point: { revision: { tx: "0" } } },
  ]);
  expect(await history.inspect("snap", "both", [a.book, b.book])).toMatchObject([
    { assurance: "captured", pin: { doc: "a", tx: "0" } }, { assurance: "captured", pin: { doc: "b", tx: "0" } },
  ]);
  for (const mixed of [{ head: true as const, tx: "1" }, { tx: "0", recordedAtMs: "1" }, { ...query, runId: "r" }]) {
    await expect(history.align(sources, mixed)).rejects.toThrow("InvalidRequest");
    await expect(history.tag("snap", "mixed", sources, mixed)).rejects.toThrow("InvalidRequest");
  }
});

it("reports an authorized uncreated peer without inventing bounds or binding a partial tag", async () => {
  const a = workbook("ready"), b = workbook("uncreated"), c = workbook("denied");
  await a.create();
  c.revoke();
  expect(await history.align([b.book, c.book, a.book])).toMatchObject([
    { status: "SourceUnavailable", doc: "uncreated", head: null, floor: null },
    { status: "Found", doc: "ready", head: { tx: "0" } },
  ]);
  await expect(history.tag("snap", "missing", [a.book, b.book])).rejects.toThrow("SourceUnavailable");
  await expect(history.at(b.book)).rejects.toThrow("SourceUnavailable");
  await expect(history.inspect("snap", "missing", [a.book])).rejects.toThrow("UnknownTag");
});

it("takes tag bounds after identification and refuses an incoherent recovered head", async () => {
  const storage = new MemoryStorage(), replacement = new MemoryStorage();
  const a = workbook("recreated", "0", storage), b = workbook("recreated", "0", replacement);
  await a.create();
  await a.set("old", "1");
  await b.create();
  await b.set("new", "1");
  await b.set("latest", "2");
  const original = storage.exportBytes();
  const replacing = (onRead: number) => {
    let reads = 0;
    return { ...a.book, async historyBounds() {
      const bounds = await a.book.historyBounds();
      if (++reads === onRead) storage.importBytes(replacement.exportBytes());
      return bounds;
    } };
  };

  await expect(history.at(replacing(1))).rejects.toThrow("Conflict");
  storage.importBytes(original);
  await expect(history.tag("snap", "raced", [replacing(2)])).rejects.toThrow("Conflict");
  await expect(history.inspect("snap", "raced", [a.book])).rejects.toThrow("UnknownTag");

  storage.importBytes(original);
  const reloaded = { ...a.book, async historyAccess() {
    const access = await a.book.historyAccess();
    storage.importBytes(original);
    return access;
  } };
  await expect(history.tag("snap", "reloaded", [reloaded])).rejects.toThrow("Forbidden");
  await expect(history.inspect("snap", "reloaded", [a.book])).rejects.toThrow("UnknownTag");

  storage.importBytes(original);
  await history.tag("snap", "coherent", [replacing(1)]);
  expect(await history.inspect("snap", "coherent", [a.book])).toMatchObject([
    { pin: await b.book.pin(), state: { cells: [{ input: "latest" }] } },
  ]);
});

it("keeps custom catalogs atomic when a tag is interrupted before an equal-commit recreation", async () => {
  const names = new Map<string, string>();
  let interrupted = false;
  const catalog = new CutCatalog({ storage: {
    async get(scope, name) { return names.get(canonical([scope, name])) ?? null; },
    async createOrGet(scope, name, cut) {
      if (interrupted) throw new Error("Interrupted");
      const key = canonical([scope, name]);
      if (!names.has(key)) names.set(key, cut);
      return names.get(key)!;
    },
  } });
  const review = createHistory({ wasm: loadHistoryWasm(), catalog });
  const storage = new MemoryStorage();
  const { book, create } = workbook("custom", "0", storage);
  await create();
  const pin = await book.pin();
  await review.tag("scope", "saved", [book]);
  interrupted = true;
  await expect(review.tag("scope", "retry", [book])).rejects.toThrow("Interrupted");
  await expect(review.inspect("scope", "retry", [book])).rejects.toThrow("UnknownTag");

  storage.importBytes(storage.exportBytes());
  expect(await book.pin()).toEqual(pin);
  interrupted = false;
  await review.tag("scope", "retry", [book]);
  expect(await review.inspect("scope", "retry", [book])).toMatchObject([{ pin }]);
  await expect(review.inspect("scope", "saved", [book])).rejects.toThrow("Forbidden");
});

it("finds a reversal in ISO week 36 even when the sheet only stores the latest amount", async () => {
  const a = workbook("amount");
  await a.create();
  const week36 = { startMs: ms("2026-08-31"), endMs: ms("2026-09-07") };
  await a.set("20", ms("2026-08-30"));
  await a.set("40", week36.startMs);
  await a.set("20", ms("2026-09-06"));
  await a.set("60", week36.endMs);
  const first = await a.book.revisionAt("1"), last = await a.book.revisionAt("3");
  expect(history.diff(amounts(first.state), amounts(last.state))).toEqual([]);
  expect(await history.transitions(a.book, week36, amounts)).toMatchObject([
    { revision: { tx: "2" }, changes: [{ id: "North", before: "20", after: "40" }] },
    { revision: { tx: "3" }, changes: [{ id: "North", before: "40", after: "20" }] },
  ]);
  const iter = history.between(a.book, { startMs: "1", endMs: ms("2026-09-09") });
  const seen = [];
  for await (const { after } of iter) {
    seen.push(after.revision.tx);
    if (seen.length === 1) await a.set("70", week36.endMs);
  }
  expect(seen).toEqual(["1", "2", "3", "4"]);
});

it("restores exact pins after compaction and forks independent editable copies with permission checks", async () => {
  const a = workbook("one"), b = workbook("two");
  await Promise.all([a.create(), b.create()]);
  await a.set("10", "1");
  await b.set("20", "1");
  const sources = [a.book, b.book];
  const capture = (recordedAtMs: string) => history.tag("team", "close", sources, { recordedAtMs });
  expect(await capture("1")).toBe(await capture("1"));
  await a.set("100", "2");
  await expect(capture("2")).rejects.toThrow("NameConflict");
  const start = await a.book.pin("0"), end = await a.book.pin("2");
  const slice = await a.book.slice("0", "2", end);
  for (const mode of ["restore", "re-execute"] as const) {
    expect(await history.replay(a.book, slice, { start, end }, mode)).toMatchObject({ grade: mode, revision: { tx: "2" } });
  }
  const sealed = new Map<string, SealedSlice<Snapshot>>();
  await a.book.sealAndCompactThrough("2", {
    async put(key, bytes) { sealed.set(key, bytes); }, async get(key) { return sealed.get(key) ?? null; },
  });
  expect(await history.at(a.book, { recordedAtMs: "1" })).toMatchObject({ status: "BelowFloor" });
  const copy = await history.fork("team", "close", sources, new Map([["one", "alpha"], ["two", "beta"]]));
  const workspace = await history.forkWorkspace("team", "close", sources, new Map([["one", "alpha"], ["two", "beta"]]));
  const restored = createWorkbook({ wasm, doc: "alpha", storage: workspace.storage });
  expect(await restored.revisionAt("0")).toMatchObject({ recordedAtMs: "2", clockMs: null,
    txMeta: { evidenceRefs: [copy[0]!.source.commitDigest] }, state: copy[0]!.state });
  await restored.apply({ requestId: "new", baseTx: "0", edits: [edit("200")] });
  expect((await restored.snapshot()).state.cells[0]?.input).toBe("200");
  expect(copy).toMatchObject([
    { doc: "alpha", source: { tx: "1" }, state: { tx: "0", cells: [{ input: "10" }] } },
    { doc: "beta", source: { tx: "1" }, state: { tx: "0", cells: [{ input: "20" }] } },
  ]);
  const edited = a.book.kit.apply({ state: copy[0]!.state, ctx: sample.ctx, baseTx: "0", edits: [edit("900")] });
  expect(edited.state.cells[0]?.input).toBe("900");
  expect((await a.book.snapshot()).state.cells[0]?.input).toBe("100");
  b.revoke();
  await expect(history.inspect("team", "close", sources)).rejects.toThrow("Forbidden");
});

it("tags a Sheet and a Table without prior registration and stages both in private storage", async () => {
  const a = workbook("sheet");
  await a.create();
  const tableWasm = compileBuild(loadTableWasm());
  const open = (doc: string, storage: MemoryStorage) => createDurableTable({ wasm: tableWasm,
    store: { doc, storage, brain: a.book.brain, actor: "tester", authorize: ({ doc }) => doc !== "denied",
      sampleContext: () => sample.ctx, sampleRecordedAtMs: () => "1", requireBuild: true } });
  const table = open("table", new MemoryStorage());
  await table.create({ requestId: "create" });
  await table.apply({ baseTx: "0", requestId: "start", edits: [
    { op: "createTable", name: "calls", columns: [{ name: "customer", kind: ["text"], required: true }] },
  ] });
  const members = [a.book, table] as const;
  const cutoff = { recordedAtMs: "1" };
  expect((await history.align(members, cutoff)).map(m => m.head?.engine)).toEqual(["mayotray.sheet/1", "mayotray.table/1"]);
  await history.tag("mixed", "first", members);
  const entries = await history.inspect("mixed", "first", members);
  expect(entries.map(entry => entry.pin.tx)).toEqual(["0", "1"]);
  const ids = new Map([["sheet", "copy-sheet"], ["table", "denied"]]);
  await expect(history.forkWorkspace("mixed", "first", members, ids)).rejects.toThrow("Forbidden");
  ids.set("table", "copy-table");
  const workspace = await history.forkWorkspace("mixed", "first", members, ids);
  const fork = open("copy-table", workspace.storage);
  await fork.apply({ baseTx: "0", requestId: "add", edits: [
    { op: "insertRow", table: "calls", id: "a", values: { customer: ["text", "North"] } },
  ] });
  expect((await fork.head()).digest).not.toBe((await table.head()).digest);
  expect(await workspace.storage.head("copy-sheet")).toMatchObject({ tx: "0" });
  expect(await workspace.storage.head("sheet")).toBeNull();
});

it("answers a ten-minute recording question in a 2024 simulation and refuses an ambiguous rewind", async () => {
  const a = workbook("sim", ms("2026-01-01T13:58Z"));
  await a.create();
  const march = time.transition(model, { op: "advanceTo", positionMs: ms("2024-03-31") }).clock;
  await a.set("100", ms("2026-01-01T14:01Z"), march);
  const rewind = time.transition(march, { op: "seek", positionMs: origin.positionMs }).clock;
  await a.set("200", ms("2026-01-01T14:07Z"), rewind);
  const query = { clockId: origin.clockId, runId: origin.runId, clockMs: march.positionMs,
    recordedAtMs: ms("2026-01-01T14:10Z") };
  const changes = await history.transitions(a.book, { startMs: ms("2026-01-01T14:00Z"), endMs: query.recordedAtMs }, amounts);
  expect(changes).toHaveLength(2);
  expect(await history.at(a.book, query)).toMatchObject({ status: "Ambiguous", segments: ["0", "1"] });
  expect(await history.at(a.book, { ...query, segmentId: "1" })).toMatchObject({
    point: { clockMs: origin.positionMs, state: { cells: [{ input: "200" }] } },
  });
  expect(await history.at(a.book, { ...query, recordedAtMs: ms("2026-01-01T14:06Z") })).toMatchObject({
    point: { clockMs: march.positionMs, state: { cells: [{ input: "100" }] } },
  });
});

it("ignores undated evidence in a different segment only when the segment is specified", async () => {
  const { book, create, set } = workbook("legacy-segment");
  await create();
  const forward = time.transition(model, { op: "advanceTo", positionMs: ms("2024-03-31") }).clock;
  await set("old", "10", forward);
  const rewind = time.transition(forward, { op: "seek", positionMs: origin.positionMs }).clock;
  await set("current", "20", rewind);
  const source = { ...book, async revisionAt(tx: string) {
    const point = await book.revisionAt(tx);
    return tx === "1" ? { ...point, recordedAtMs: null, observedAtMs: null } : point;
  }, async recording(tx: string) {
    const point = await book.recording(tx);
    return tx === "1" ? { ...point, recordedAtMs: null, observedAtMs: null } : point;
  } };
  const query = { clockId: origin.clockId, runId: origin.runId, clockMs: forward.positionMs, recordedAtMs: "20" };
  expect(await history.at(source, query)).toMatchObject({ status: "TimeUnavailable" });
  expect(await history.at(source, { ...query, segmentId: "0" })).toMatchObject({ status: "TimeUnavailable" });
  const exact = { ...query, segmentId: "1" };
  const selection = { status: "Found", point: { revision: { tx: "2" }, state: { cells: [{ input: "current" }] } } };
  expect(await history.at(source, exact)).toMatchObject(selection);
  expect(await history.align([source], exact)).toMatchObject([selection]);
  await history.tag("segments", "dated", [source], exact);
  expect(await history.inspect("segments", "dated", [book])).toMatchObject([{ pin: await book.pin("2") }]);
});

it("keeps exact fractions, isolates forks and rejects stale drivers and duplicate mutations", () => {
  const driver = time.driver(model);
  const play = { requestId: "start", expectedStep: "0",
    command: { op: "play" as const, rate: { numerator: "1", denominator: "3" } } };
  const receipt = driver.send(play);
  const tick = { op: "tick" as const, elapsedMs: "1" };
  expect(driver.send(play)).toEqual(receipt);
  expect(() => driver.send({ ...play, requestId: "other" })).toThrow("Conflict");
  expect(() => driver.send({ ...play, command: tick })).toThrow("RequestMismatch");
  for (let step = 1; step <= 100; step++) driver.send({ expectedStep: String(step), requestId: String(step), command: tick });
  const combined = time.transition(receipt.clock, { ...tick, elapsedMs: "100" }).clock;
  expect(driver.sample()).toMatchObject({ positionMs: combined.positionMs, remainder: "1" });
  expect(time.driver(combined).sample().mode).toBe("paused");
  const fork = time.fork(combined, "alternative");
  expect(fork.parent?.runId).toBe("baseline");
  expect(() => time.transition(fork, tick)).toThrow("Paused");
  const day = time.advance({ positionMs: "0", elapsedMs: "1000", numerator: "86400", denominator: "1", remainder: "0" });
  expect(day.positionMs).toBe("86400000");
  expect(() => time.transition(fork, { op: "advanceBy", elapsedMs: "9223372036854775807" })).toThrow();
});

it("owns the events retained by a driver retry", () => {
  const driver = time.driver(model);
  const event = { id: "e", atMs: model.positionMs, priority: 1, payload: { target: "one" } };
  const request = { requestId: "event", expectedStep: "0", command: { op: "nextEvent" as const }, events: [event] };
  const retry = structuredClone(request);
  const first = driver.send(request);
  event.id = "renamed";
  event.payload.target = "two";
  expect(driver.send(retry)).toEqual(first);
  first.crossed![0]!.id = "edited";
  expect(driver.send(retry).crossed).toEqual(retry.events);
});

it("preserves sub-millisecond position on equal advances and reduces carry before changing rates", () => {
  const start = time.create({ ...origin, positionMs: "0" });
  const play = (clock: typeof start, denominator: string, numerator = "1") =>
    time.transition(clock, { op: "play", rate: { numerator, denominator } }).clock;
  const pause = (clock: typeof start, elapsedMs: string) => time.transition(clock, { op: "pause", elapsedMs }).clock;
  const fraction = pause(play(start, "3"), "10");
  expect(fraction).toMatchObject({ positionMs: "3", remainder: "1" });
  const same = time.transition(fraction, { op: "advanceTo", positionMs: "3" }).clock;
  const due = time.transition(same, { op: "nextEvent" }, [{ id: "due", atMs: "3", priority: 1 }]).clock;
  expect(due).toMatchObject({ remainder: "1", segmentId: "0" });
  expect(time.transition(same, { op: "seek", positionMs: "3" }).clock).toMatchObject({ remainder: "0", segmentId: "1" });
  expect(() => time.transition(fraction, { op: "advanceTo", positionMs: "2" })).toThrow("RewindRequiresSeek");
  let carried = due;
  for (const denominator of ["1000000007", "1000000009", "1000000033", "1000000087"]) {
    carried = pause(play(carried, denominator), "0");
    expect(BigInt(carried.denominator)).toBe(BigInt(denominator) * 3n);
  }
  expect(pause(play(carried, "6", "2"), "2")).toMatchObject({ positionMs: "4", remainder: "0" });
  const zero = pause(play(start, "5000000001"), "0");
  expect(play(zero, "5000000003").denominator).toBe("5000000003");
});

it("uses pinned Calendar TZif rules for a 23-hour civil day", () => {
  const kit = createCalendar(loadCalendarWasm());
  const ctx = { ...sample.ctx, tzVersion: "2026f" };
  const zone = "America/Chicago";
  const bytes = "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000545a696632000000000000000000000000000000000000000000000000000000000000040000000200000008000000006b36ec80000000006b964900000000006ccffff0000000006d18200000010000ffffaba00004ffffb9b0010043445400435354000a0a";
  const state = kit.apply({ state: kit.init({ ctx }).state, baseTx: "0", ctx,
    edits: [{ op: "registerZone", zone: { id: zone, source: { mode: "tzif", bytes } } }] }).state;
  const travel = createTimeTravel({ wasm: clockModule, calendar: { tzVersion: ctx.tzVersion,
    scheduleNextAfterCompletion: input => kit.scheduleNextAfterCompletion({ state, ...input }) } });
  const saturday = travel.create({ ...origin, timeZone: zone, tzVersion: ctx.tzVersion, positionMs: ms("2027-03-13T18:00Z") });
  expect(travel.transition(saturday, { op: "advanceCalendar", days: 1 }).clock.positionMs).toBe(ms("2027-03-14T17:00Z"));
  expect(travel.sampleCalendar(saturday, { op: "advanceCalendar", days: 1 })).toEqual({
    positionMs: ms("2027-03-14T17:00Z"), tzVersion: ctx.tzVersion,
  });
  expect(travel.transition(saturday, { op: "advanceBy", elapsedMs: "86400000" }).clock.positionMs).toBe(ms("2027-03-14T18:00Z"));
});

it("limits immediate events and retries only incomplete participants", async () => {
  const queue = [{ id: "b", atMs: model.positionMs, priority: 1 }, { id: "a", atMs: model.positionMs, priority: 1 }];
  expect(time.transition(model, { op: "nextEvent" }, queue).crossed?.map(e => e.id)).toEqual(["a", "b"]);
  expect(await drain(model, () => queue, async () => {}, { passes: 1, events: 4 }))
    .toEqual({ completed: ["a", "b"], stalled: ["a", "b"] });
  const calls: string[] = [];
  const submit = delivery(model, new Map([
    ["one", async () => { calls.push("one"); }],
    ["two", async () => { calls.push("two"); if (calls.length === 2) throw new Error("offline"); }],
  ]));
  expect(await submit()).toEqual({ complete: false, pending: ["two"] });
  expect(await submit()).toEqual({ complete: true, pending: [] });
  expect(calls).toEqual(["one", "two", "two"]);
});
