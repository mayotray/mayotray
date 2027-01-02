import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createKvHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { canonical, createKvSliceArchive, createKvStorage, createLocalSession, createSession } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createMemoryKV, type TransactionalKV } from "@mayotray/kv";
import { createSqliteKV } from "@mayotray/kv/sqlite";
import { createDurablePalette, createPalette } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";
import { createDurableSheet } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createDurableTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createDurableTimeTravel, type Clock, type Command } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";

const dir = mkdtempSync(join(tmpdir(), "mayotray-session-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const brain = createBrain({ wasm: loadBrainWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const origin = { clockId: "close", runId: "base", positionMs: "0", timeZone: "UTC", tzVersion: "2026e" };
const time = { wasm: loadTimetravelWasm() };
const history = (kv: TransactionalKV, namespace = "app") => createKvHistory({ wasm: loadHistoryWasm(), kv, namespace });
const session = (kv: TransactionalKV, namespace = "app") => createSession({
  brain, storage: createKvStorage(kv, namespace), actor: "alex", authorize: () => true, sampleContext: () => ctx,
});
const play = { expectedStep: "0", requestId: "play",
  command: { op: "play" as const, rate: { numerator: "1", denominator: "3" } } };
const tick = { expectedStep: "1", requestId: "tick",
  command: { op: "tick" as const, elapsedMs: "10" }, events: [{ id: "pay", atMs: "2", priority: 1 }] };

it("binds independent typed engines in one scratch session", async () => {
  const s = createLocalSession({ brain });
  const sheet = s.open("book", createDurableSheet, { wasm: loadSheetWasm("tier0_calc") });
  const table = s.open("table", createDurableTable, { wasm: loadTableWasm() });
  await sheet.create({ requestId: "start" });
  await table.create({ requestId: "start" });
  expect((await sheet.snapshot()).state.cells).toEqual([]);
  expect((await table.snapshot()).state.tables).toEqual([]);
  expect(() => s.open("", createDurableSheet, { wasm: loadSheetWasm("tier0_calc") })).toThrow("InvalidRequest");
  expect(() => createSession({ ...s.store("x"), storage: null! })).toThrow("InvalidSession");
  expect(() => createDurableSheet({ wasm: loadSheetWasm("tier0_calc"), store: undefined! })).toThrow("InvalidSession");
});

it("honors denying Sheet services on literals and prototypes in direct and session opens", async () => {
  const wasm = loadSheetWasm("tier0_calc");
  const storage = createKvStorage(createMemoryKV(), "app");
  class Store {
    readonly brain = brain;
    readonly storage = storage;
    readonly actor = "alex";
    readonly doc = "book";
    #allowed = false;
    authorize() { return this.#allowed; }
    sampleContext() { return ctx; }
  }
  const literal = { actor: "alex", doc: "book", brain, storage, authorize: () => false, sampleContext: () => ctx };
  for (const store of [literal, new Store()]) {
    const direct = createDurableSheet({ wasm, store });
    const opened = createSession(store).open(store.doc, createDurableSheet, { wasm });
    for (const book of [direct, opened]) {
      await expect(book.create({ requestId: "denied" })).rejects.toThrow("Forbidden");
      expect(await storage.head(store.doc)).toBeNull();
    }
  }
  expect(() => createDurableSheet({ wasm, store: { ...literal, authorize: undefined! } })).toThrow("InvalidSession");
});

it("persists distinct Unicode and literal percent-escaped Palette IDs through removal and revert", async () => {
  const path = join(dir, "palette.sqlite");
  const wasm = loadPaletteWasm();
  const plain = createPalette({ wasm });
  const swatch = { id: "été", value: "#ff0", version: "été/1" };
  const escaped = { ...swatch, id: encodeURIComponent(swatch.id), value: "#f00" };
  const open = (kv: TransactionalKV) => session(kv).open("colors", createDurablePalette, { wasm });
  {
    using kv = createSqliteKV({ path });
    const colors = open(kv);
    await colors.create({ requestId: "init" });
    await colors.apply({ requestId: "save", baseTx: "0", edits: [swatch, escaped].map(swatch => ({ op: "swatch", swatch })) });
  }
  using kv = createSqliteKV({ path });
  const colors = open(kv);
  async function marks() {
    const { state } = await colors.snapshot();
    expect(Object.keys(state.records).every(key => /^[ -~]+$/.test(key))).toBe(true);
    return Object.values(state.records).flatMap(item => item.kind === "swatch" ? [plain.mark(item.swatch)] : []);
  }
  const saved = [plain.mark(swatch), plain.mark(escaped)];
  expect(await marks()).toEqual(expect.arrayContaining(saved));
  await colors.apply({ requestId: "remove", baseTx: "1", edits: [{ op: "remove", kind: "swatch", id: swatch.id }] });
  expect(await marks()).toEqual([plain.mark(escaped)]);
  await colors.revertTo({ requestId: "restore", baseTx: "2", tx: "1" });
  expect(await marks()).toEqual(expect.arrayContaining(saved));
});

it("keeps a multi-document tag invisible until every slice is stored and the name binds", async () => {
  const kv = createMemoryKV(), s = session(kv);
  const sheet = s.open("book", createDurableSheet, { wasm: loadSheetWasm("tier0_calc") });
  const clock = s.open("time", createDurableTimeTravel, time);
  await sheet.create({ requestId: "init" });
  await clock.create({ requestId: "init", origin });
  const sources = [sheet, clock] as const;
  const h = history(kv);
  for (const stage of ["slice", "tag"]) {
    let writes = 0;
    const interrupted = history({ ...kv, async putIfAbsent(key, value) {
      if (key[3] === stage && (stage === "tag" || ++writes === 2)) throw Error("Interrupted");
      return kv.putIfAbsent(key, value);
    } });
    await expect(interrupted.tag("scope", "close", sources)).rejects.toThrow("Interrupted");
    await expect(h.inspect("scope", "close", sources)).rejects.toThrow("UnknownTag");
  }
  await h.tag("scope", "close", sources);
  expect(await h.inspect("scope", "close", sources)).toHaveLength(2);
  const denied = createDurableTimeTravel({ ...time, store: { ...s.store("time"), authorize: () => false } });
  await expect(h.inspect("scope", "close", [sheet, denied])).rejects.toThrow("Forbidden");
  const pin = await clock.pin();
  const key = canonical([pin.commitDigest, (await clock.historyAccess()).identity]);
  await kv.put(["mayotray.history/1", "app", "scope", "slice", key], new TextEncoder().encode("{}"));
  await expect(h.tag("scope", "copy", sources)).rejects.toThrow("ArchiveConflict");
  await expect(h.inspect("scope", "copy", sources)).rejects.toThrow("UnknownTag");
});

it.each(["memory", "sqlite"])("rechecks every member after archive readback on %s", async backend => {
  using db = backend === "sqlite" ? createSqliteKV({ path: join(dir, "revoke.sqlite") }) : null;
  const kv = db ?? createMemoryKV();
  let allowed = true;
  const s = session(kv);
  const first = createDurableTimeTravel({ ...time, store: { ...s.store("a"), authorize: () => allowed } });
  const second = s.open("b", createDurableTimeTravel, time);
  const members = [first, second];
  for (const clock of members) await clock.create({ requestId: "init", origin });
  const h = history(kv);
  await h.tag("scope", "saved", members);
  const ids = new Map([["a", "first"], ["b", "second"]]);
  for (const operation of ["tag", "inspect", "forkWorkspace"]) {
    allowed = true;
    let reads = 0;
    const review = history({ ...kv, async get(key) {
      const value = await kv.get(key);
      if (key[3] === "slice" && ++reads === members.length) allowed = false;
      return value;
    } });
    const attempt = operation === "tag" ? review.tag("scope", "denied", members)
      : operation === "inspect" ? review.inspect("scope", "saved", members)
      : review.forkWorkspace("scope", "saved", members, ids);
    await expect(attempt).rejects.toThrow("Forbidden");
    expect(reads).toBe(2);
  }
  expect(await kv.get(["mayotray.history/1", "app", "scope", "tag", "denied"])).toBeNull();
});

it.each(["memory", "sqlite"])("binds legacy and new tags to the original incarnation on %s", async backend => {
  using db = backend === "sqlite" ? createSqliteKV({ path: ":memory:" }) : null;
  const kv = db ?? createMemoryKV(), h = history(kv);
  async function seed(db: TransactionalKV, namespace = "app") {
    const store = { ...session(db, namespace).store("clock"), sampleRecordedAtMs: () => "42" };
    const clock = createDurableTimeTravel({ ...time, store });
    await clock.create({ requestId: "init", origin });
    return clock;
  }
  const clock = await seed(kv);
  const pin = await clock.pin();
  const sourceId = (await clock.historyAccess()).identity;
  const legacy = { ...await clock.slice(pin.tx, pin.tx, pin), sourceId };
  const prefix = ["mayotray.history/1", "app", "scope"];
  const encode = (value: unknown) => new TextEncoder().encode(canonical(value));
  await kv.put([...prefix, "slice", pin.commitDigest], encode(legacy));
  await kv.put([...prefix, "tag", "legacy"], encode({ assurance: "captured", members: [pin] }));
  expect(await h.inspect("scope", "legacy", [clock])).toMatchObject([{ pin }]);
  await h.tag("scope", "legacy", [clock]);
  await h.tag("scope", "saved", [clock]);
  const interrupted = history({ ...kv, async putIfAbsent(key, value) {
    if (key[3] === "tag") throw Error("Interrupted");
    return kv.putIfAbsent(key, value);
  } });
  await expect(interrupted.tag("scope", "interrupted", [clock])).rejects.toThrow("Interrupted");
  await expect(h.inspect("scope", "interrupted", [clock])).rejects.toThrow("UnknownTag");
  const foreign = [await seed(kv, "other"), await seed(createMemoryKV())];
  for (const source of foreign) {
    await expect(h.tag("scope", "foreign", [source])).rejects.toThrow("Forbidden");
    await expect(h.inspect("scope", "saved", [source])).rejects.toThrow("Forbidden");
  }
  for (const [key] of await kv.scan(["mayotray.host/1", "app", "clock"])) await kv.delete(key);
  const recreated = await seed(kv);
  foreign.push(recreated);
  expect((await recreated.historyAccess()).identity).not.toBe(sourceId);
  expect(await recreated.pin()).toEqual(pin);
  await h.tag("scope", "recreated", [recreated]);
  expect(await h.inspect("scope", "recreated", [recreated])).toMatchObject([{ pin }]);
  await h.tag("scope", "interrupted", [recreated]);
  expect(await h.inspect("scope", "interrupted", [recreated])).toMatchObject([{ pin }]);
  await expect(h.tag("scope", "legacy", [recreated])).rejects.toThrow("Forbidden");
  await expect(h.inspect("scope", "legacy", [recreated])).rejects.toThrow("Forbidden");
  for (const source of foreign) {
    expect(await source.pin()).toEqual(pin);
    await expect(h.inspect("scope", "saved", [source])).rejects.toThrow("Forbidden");
    await expect(h.forkWorkspace("scope", "saved", [source], new Map([["clock", "copy"]]))).rejects.toThrow("Forbidden");
  }
});

it("reopens a mixed Unicode cut with the same pins and source identities on SQLite KV", async () => {
  const path = join(dir, "unicode.sqlite");
  const docs = ["café", "plain", "東京"];
  const open = (kv: TransactionalKV) => docs.map(doc => createDurableTimeTravel({
    ...time, store: { ...session(kv).store(doc), sampleRecordedAtMs: () => "42" },
  }));
  let pins, digest;
  {
    using kv = createSqliteKV({ path });
    const sources = open(kv);
    for (const source of sources) await source.create({ requestId: "init", origin });
    pins = await Promise.all(sources.map(source => source.pin()));
    digest = await history(kv).tag("scope", "unicode", sources.toReversed());
  }
  using kv = createSqliteKV({ path });
  const sources = open(kv), review = history(kv);
  expect(await review.tag("scope", "unicode", sources)).toBe(digest);
  expect((await review.inspect("scope", "unicode", sources)).map(({ pin }) => pin)).toEqual(pins);
  for (const [key] of await kv.scan(["mayotray.host/1", "app", "東京"])) await kv.delete(key);
  const recreated = open(kv);
  await recreated[2]!.create({ requestId: "init", origin });
  expect(await recreated[2]!.pin()).toEqual(pins[2]);
  await expect(review.inspect("scope", "unicode", recreated)).rejects.toThrow("Forbidden");
});

it("binds separate tag storage to the trusted SQLite source across reopen", async () => {
  const kv = createMemoryKV(), path = join(dir, "sources.sqlite");
  function open(storage: ReturnType<typeof createSqliteStore>) {
    const clock = createDurableTimeTravel({ ...time, store: { ...session(kv).store("time"), storage } });
    const review = createKvHistory({ wasm: loadHistoryWasm(), kv, namespace: "tags",
      workspace: doc => storage.historyIdentity(doc) });
    return { clock, review };
  }
  {
    using storage = createSqliteStore({ path });
    const { clock, review } = open(storage);
    await clock.create({ requestId: "init", origin });
    await review.tag("scope", "saved", [clock]);
  }
  using storage = createSqliteStore({ path });
  using other = createSqliteStore({ path: ":memory:" });
  const { clock, review } = open(storage);
  const foreign = open(other).clock;
  await foreign.create({ requestId: "init", origin });
  await expect(review.inspect("scope", "saved", [foreign])).rejects.toThrow("Forbidden");
  expect((await review.inspect("scope", "saved", [clock]))[0]?.state).toEqual(await clock.sample());
});

it("preserves exact clock positions and reduces fractional carry over durable rate changes", async () => {
  const kv = createMemoryKV();
  const open = () => session(kv).open("time", createDurableTimeTravel, time);
  await open().create({ requestId: "init", origin });
  let step = 0;
  async function send(command: Command) {
    const result = await open().send({ expectedStep: String(step), requestId: "step-" + step, command });
    step++;
    expect(await open().sample()).toEqual(result.clock);
    return result.clock;
  }
  await send(play.command);
  await send({ op: "pause", elapsedMs: "10" });
  expect(await send({ op: "advanceTo", positionMs: "3" })).toMatchObject({ remainder: "1", segmentId: "0" });
  await expect(send({ op: "advanceTo", positionMs: "2" })).rejects.toThrow("RewindRequiresSeek");
  for (const denominator of ["1000000007", "1000000009", "1000000033"]) {
    await send({ op: "play", rate: { numerator: "1", denominator } });
    expect(await send({ op: "pause", elapsedMs: "0" })).toMatchObject({
      denominator: String(3n * BigInt(denominator)), remainder: denominator,
    });
  }
  expect(await send({ op: "seek", positionMs: "3" })).toMatchObject({ remainder: "0", segmentId: "1" });
  for (const denominator of ["10007", "10009", "10037", "10039", "10061"]) {
    await send({ op: "play", rate: { numerator: "1", denominator } });
    expect(await send({ op: "pause", elapsedMs: "0" })).toMatchObject({ denominator, remainder: "0" });
  }
});

it.each(["memory", "sqlite"])("rejects invalid or altered clock receipts before and after compaction on %s", async backend => {
  using db = backend === "sqlite" ? createSqliteKV({ path: join(dir, "receipt.sqlite") }) : null;
  const kv = db ?? createMemoryKV();
  const open = () => session(kv).open("time", createDurableTimeTravel, time);
  const clock = open();
  await clock.create({ requestId: "init", origin });
  await clock.send(play);
  const saved = await clock.send(tick);
  await clock.send({ expectedStep: "2", requestId: "pause", command: { op: "pause", elapsedMs: "2" } });
  const key = ["mayotray.host/1", "app", "time", "receipt", tick.requestId];
  const original = (await kv.get(key))!.value;
  for (const compact of [false, true]) {
    if (compact) await clock.sealAndCompactThrough("3", createKvSliceArchive<Clock>(kv, "app"));
    for (const changes of [
      { clock: { ...saved.clock, positionMs: "99" } },
      { crossed: [] },
      { crossed: [{ ...tick.events[0], id: "another" }] },
      { crossed: [{ ...tick.events[0], extra: true }] },
    ]) {
      const receipt = JSON.parse(new TextDecoder().decode(original));
      const result = JSON.parse(receipt.result);
      Object.assign(result.value.changes, changes);
      await kv.put(key, new TextEncoder().encode(canonical({ ...receipt, result: canonical(result) })));
      await expect(open().send(tick)).rejects.toThrow("CorruptHistory");
    }
    await kv.put(key, original);
    expect(await open().send(tick)).toEqual(saved);
    expect(await open().sample()).toMatchObject({ positionMs: "4", step: "3" });
  }
});

it("retries a persisted clock request and reads the archived tag from a new process", async () => {
  const path = join(dir, "clock.sqlite");
  const receipt = await (async () => {
    using kv = createSqliteKV({ path });
    const clock = session(kv).open("sim", createDurableTimeTravel, time);
    await clock.create({ requestId: "init", origin });
    await clock.send(play);
    const result = await clock.send(tick);
    expect(result).toMatchObject({ clock: { positionMs: "3", remainder: "1", step: "2" }, crossed: tick.events });
    await history(kv).tag("scope", "partial", [clock]);
    await clock.send({ expectedStep: "2", requestId: "stop", command: { op: "pause", elapsedMs: "2" } });
    return result;
  })();
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createBrain } from "@mayotray/brain";
    import { loadBrainWasm } from "@mayotray/brain/node";
    import { createKvStorage, createSession } from "@mayotray/host";
    import { createSqliteKV } from "@mayotray/kv/sqlite";
    import { createKvHistory } from "@mayotray/history";
    import { loadHistoryWasm } from "@mayotray/history/node";
    import { createDurableTimeTravel } from "@mayotray/timetravel";
    import { loadTimetravelWasm } from "@mayotray/timetravel/node";
    const kv = createSqliteKV({ path: process.argv[1] });
    const s = createSession({ actor: "alex", brain: createBrain({ wasm: loadBrainWasm() }),
      authorize: () => true, sampleContext: () => { throw Error("Unexpected resampling"); },
      storage: createKvStorage(kv, "app") });
    const clock = s.open("sim", createDurableTimeTravel, { wasm: loadTimetravelWasm() });
    const h = createKvHistory({ wasm: loadHistoryWasm(), kv, namespace: "app" });
    const [old] = await h.inspect("scope", "partial", [clock]);
    console.log(JSON.stringify([await clock.send(JSON.parse(process.argv[2])), old.state, await clock.sample()]));
    kv.close();
  `, path, JSON.stringify(tick)], { encoding: "utf8", cwd: fileURLToPath(new URL("..", import.meta.url)) });
  expect(JSON.parse(output)).toEqual([receipt, receipt.clock, expect.objectContaining({
    positionMs: "4", step: "3", mode: "paused", remainder: "0",
  })]);
});

it("serializes clock writers, preserves historical forks and detects lost archives", async () => {
  const kv = createMemoryKV();
  const h = history(kv);
  const open = () => session(kv).open("time", createDurableTimeTravel, time);
  const clock = open();
  await clock.create({ requestId: "create", origin });
  const start = await clock.pin();
  const attempts = await Promise.allSettled([clock.send(play), open().send({ ...play, requestId: "other" })]);
  expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
  await clock.send(tick);
  await expect(clock.send({ ...tick, command: { op: "pause", elapsedMs: "10" } })).rejects.toThrow("RequestMismatch");
  const end = await clock.pin();
  const replay = await clock.reexecute(await clock.slice("0", "2", end), { start, end });
  expect(replay.state).toEqual(await clock.sample());
  await h.tag("scope", "running", [clock]);
  await expect(history(kv, "other").inspect("scope", "running", [clock])).rejects.toThrow("UnknownTag");
  await expect(session(kv, "other").open("time", createDurableTimeTravel, time).head()).rejects.toThrow();
  const copy = await h.forkWorkspace("scope", "running", [clock], new Map([["time", "trial"]]));
  const fork = createDurableTimeTravel({ ...time, store: { ...session(kv).store("trial"), storage: copy.storage } });
  expect(await fork.sample()).toMatchObject({ mode: "paused", runId: "trial", step: "0", remainder: "1",
    parent: { runId: "base", step: "2" } });
  await clock.send({ requestId: "pause", expectedStep: "2", command: { op: "pause", elapsedMs: "0" } });
  await clock.send({ requestId: "rewind", expectedStep: "3", command: { op: "seek", positionMs: "0" } });
  expect(await clock.sample()).toMatchObject({ step: "4", segmentId: "1", remainder: "0" });
  await expect(h.tag("scope", "running", [clock])).rejects.toThrow("NameConflict");
  const key = canonical([end.commitDigest, (await clock.historyAccess()).identity]);
  await kv.delete(["mayotray.history/1", "app", "scope", "slice", key]);
  await expect(h.inspect("scope", "running", [clock])).rejects.toThrow("ArchiveRequired");
});

it("preserves a tagged clock through compaction, retains receipts and replays calendar evidence", async () => {
  const path = join(dir, "compact.sqlite");
  using kv = createSqliteKV({ path });
  const archive = createKvSliceArchive<Clock>(kv, "app");
  const h = history(kv);
  const clock = session(kv).open("sim", createDurableTimeTravel, time);
  await clock.create({ requestId: "init", origin });
  await h.tag("scope", "start", [clock]);
  const command = { requestId: "advance", expectedStep: "0", command: { op: "advanceCalendar" as const, days: 1 },
    calendarSample: { tzVersion: "2026e", positionMs: "86400000" } };
  await expect(clock.send({ ...command, calendarSample: { ...command.calendarSample, tzVersion: "2026f" } }))
    .rejects.toThrow("CalendarUnavailable");
  const receipt = await clock.send(command);
  await clock.send({ requestId: "day2", expectedStep: "1", command: { op: "advanceBy", elapsedMs: "86400000" } });
  const bounds = await clock.seal("2", archive);
  expect(await clock.seal("2", archive)).toEqual(bounds);
  const build = ["mayotray.archive/1", "app", "build", bounds.start.buildDigest];
  const bytes = (await kv.get(build))!.value;
  await kv.put(build, new Uint8Array([0]));
  await expect(clock.compact("2", archive)).rejects.toThrow("BuildMismatch");
  expect((await clock.historyBounds()).floor).toBe("0");
  await kv.put(build, bytes);
  await clock.compact("2", archive, { pruneReceiptsBeforeTx: "1" });
  expect((await clock.historyBounds()).floor).toBe("2");
  await expect(clock.sample("0")).rejects.toThrow("BelowFloor");
  expect(await clock.send(command)).toEqual(receipt);
  await expect(clock.create({ requestId: "init", origin })).rejects.toThrow();
  expect((await h.inspect("scope", "start", [clock]))[0]?.state).toMatchObject({ step: "0" });
  kv.close();
  using disk = createSqliteKV({ path });
  const saved = (await createKvSliceArchive<Clock>(disk, "app").get(bounds.key))!;
  const rebuilt = session(disk).open("sim", createDurableTimeTravel, { wasm: saved.builds[bounds.start.buildDigest]! });
  expect((await rebuilt.reexecute(saved.slice, bounds)).state).toEqual(await rebuilt.sample());
  expect(await rebuilt.send(command)).toEqual(receipt);
  await disk.delete(build);
  await expect(createKvSliceArchive(disk, "app").get(bounds.key)).rejects.toThrow("BuildUnavailable");
});
