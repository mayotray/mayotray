import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { canonical, compileBuild, createKvStorage, createSession, MemoryStorage } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createSqliteKV } from "@mayotray/kv/sqlite";
import { createPdf } from "@mayotray/pdf";
import { loadPdfWasm } from "@mayotray/pdf/node";
import { createTimeTravel } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { openHistory } from "../examples/history-storage.mjs";
import { durableFixtures, loadFixtureSdk, recordFixtures } from "./durable-fixtures.mjs";

const directory = mkdtempSync(join(tmpdir(), "mayotray-engine-modes-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it("reopens the finance review in a separate process and varies owners, declarations and time independently", () => {
  const demo = fileURLToPath(new URL("../examples/finance-review.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [demo, ...args], {
    encoding: "utf8", env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
  }).trim();
  const path = run("seed");
  const answer = run("review", path);
  expect(run("review", path)).toBe(answer);
  expect(JSON.parse(answer)).toEqual({
    yellowTargets: 2,
    tuesday: [{ customer: "North", usdMinor: "16250" }],
    thursdayWithTuesdayOwners: [],
    thursday: [{ customer: "South", usdMinor: "5200" }],
    pinnedRule: [{ color: "#ff0", ids: ["inv-1"] }, { color: "#0f0", ids: [] }],
    revisedRule: [{ color: "#ff0", ids: ["inv-1", "inv-3"] }, { color: "#0f0", ids: ["inv-1", "inv-3"] }],
    sameModeledInstantUsdMinor: ["12500", "5000"],
  });
});
const brain = createBrain({ wasm: loadBrainWasm() });
const history = createHistory({ wasm: loadHistoryWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

// No Brain, session or storage in the reference path. Record models operate on caller-owned maps.
function stateless(name, fixture, sdk, wasm) {
  if (fixture.model) {
    const model = fixture.model(sdk, wasm);
    const rows = model.initial();
    for (const edit of fixture.edits(sdk)) model.edit(rows, edit);
    model.validate(rows);
    return { engine: model.engine, tx: "1", records: Object.fromEntries(rows) };
  }
  const factory = name === "sheet" ? "createSheetKit" : "create" + name[0].toUpperCase() + name.slice(1);
  const client = sdk[factory]({ wasm });
  const { state } = client.init({ ctx, ...fixture.statelessInit?.(sdk) });
  const before = canonical(state);
  const apply = () => client.apply({ state, ctx, baseTx: "0", edits: fixture.edits(sdk) }).state;
  const next = apply();
  expect(apply()).toEqual(next);
  expect(canonical(state)).toBe(before);
  return next;
}

it.each(Object.entries({ ...durableFixtures, ...recordFixtures }))(
  "%s agrees across caller-owned state, memory and reopened SQLite", async (name, fixture) => {
    const loaded = await loadFixtureSdk(name);
    const { sdk } = loaded;
    const wasm = compileBuild(loaded.wasm);
    const reference = stateless(name, fixture, sdk, wasm);
    const doc = "modes/" + name;
    const open = (storage, id = doc) => {
      const store = { storage, doc: id, actor: "tester", brain, authorize: () => true,
        sampleContext: () => ctx, sampleRecordedAtMs: () => "100", requireBuild: true };
      return fixture.open(sdk, wasm, store);
    };
    const request = { requestId: "edit", baseTx: "0", edits: fixture.edits(sdk) };
    async function run(host) {
      await host.create({ requestId: "create", ...fixture.init?.(sdk) });
      const receipt = await host.apply(request);
      expect((await host.revisionAt("1")).state).toEqual(reference);
      return { pin: await host.pin(), receipt };
    }

    const memory = await run(open(new MemoryStorage()));
    const kvPath = join(directory, name + "-kv.sqlite");
    const sessionOpen = kv => {
      const session = createSession({ storage: createKvStorage(kv, "app"), actor: "tester", brain,
        authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => "100", requireBuild: true });
      const factory = sdk["createDurable" + name[0].toUpperCase() + name.slice(1)];
      const config = ["plan", "workflow"].includes(name) ? fixture.statelessInit() : {};
      return session.open(doc, factory, { wasm, ...config });
    };
    const kv = createSqliteKV({ path: kvPath });
    try {
      expect(await run(sessionOpen(kv))).toEqual(memory);
    } finally {
      kv.close();
    }
    const restoredKV = createSqliteKV({ path: kvPath });
    try {
      const host = sessionOpen(restoredKV);
      expect((await host.snapshot()).state).toEqual(reference);
      expect(await host.apply(request)).toEqual(memory.receipt);
      expect(await host.pin()).toEqual(memory.pin);
    } finally {
      restoredKV.close();
    }
    const path = join(directory, name + ".sqlite");
    const disk = createSqliteStore({ path });
    try {
      expect(await run(open(disk))).toEqual(memory);
    } finally {
      disk.close();
    }
    const reopened = createSqliteStore({ path });
    try {
      const host = open(reopened);
      expect(await host.pin()).toEqual(memory.pin);
      expect((await host.revisionAt("1")).state).toEqual(reference);
      expect(await host.apply(request)).toEqual(memory.receipt);
      expect(await host.pin()).toEqual(memory.pin);
      await history.tag("modes", name, [host], { recordedAtMs: "100" });
      const [entry] = await history.inspect("modes", name, [host]);
      expect(entry.pin).toEqual(memory.pin);
      expect(entry.state).toEqual(reference);
      const copy = doc + "/copy";
      const workspace = await history.forkWorkspace("modes", name, [host], new Map([[doc, copy]]));
      expect((await open(workspace.storage, copy).revisionAt("0")).state)
        .toEqual(host.kit.fork({ state: reference }).state);
    } finally {
      reopened.close();
    }
  },
);

it("Brain plans the same decision without retaining the caller's head or receipt", () => {
  const input = { method: "create", head: null, baseTx: null, at: null, sourceHead: null,
    prior: null, fingerprint: "a".repeat(64) };
  const decision = brain.plan(input);
  expect(decision).toMatchObject({ action: "stage", tx: "0" });
  expect(brain.plan(input)).toEqual(decision);
});

it("PDF renders identical bytes from caller-owned content", () => {
  const pdf = createPdf({ wasm: loadPdfWasm() });
  const input = { kind: "layout", blocks: [{ kind: "text", text: "North" }] };
  const first = pdf.render(input);
  expect(first.pages).toBe(1);
  expect(pdf.render(input).bytes).toEqual(first.bytes);
});

it("TimeTravel restores a clock sample separately from driver receipts", () => {
  const time = createTimeTravel({ wasm: loadTimetravelWasm() });
  const origin = time.create({ clockId: "audit", runId: "demo", positionMs: "0",
    timeZone: ctx.timeZone, tzVersion: ctx.tzVersion });
  const driver = time.driver(origin);
  const request = { expectedStep: "0", requestId: "tick-1", command: { op: "advanceBy", elapsedMs: "10" } };
  const expected = time.transition(origin, request.command);
  expect(driver.send(request)).toEqual(expected);
  expect(driver.send(request)).toEqual(expected);
  const fresh = time.driver(structuredClone(driver.sample()));
  expect(fresh.sample()).toEqual(expected.clock);
  expect(() => fresh.send(request)).toThrow("Conflict");
});

it("History can reopen a tag when the caller persists the catalog and the archive", async () => {
  const path = join(directory, "tags.sqlite");
  const { sdk, wasm } = await loadFixtureSdk("sheet");
  const open = kv => sdk.createWorkbook({ wasm, storage: createKvStorage(kv, "finance"), doc: "input", sampleContext: () => ctx });
  const disk = createSqliteKV({ path });
  let pin;
  try {
    const book = open(disk);
    await book.create({ requestId: "init" });
    pin = await book.pin();
    await openHistory(disk).tag("test", "before", [book]);
    await book.apply({ requestId: "edit", baseTx: "0", edits: durableFixtures.sheet.edits() });
  } finally {
    disk.close();
  }
  const reopened = createSqliteKV({ path });
  try {
    const book = open(reopened);
    expect((await book.pin()).tx).toBe("1");
    const fresh = createHistory({ wasm: loadHistoryWasm() });
    await expect(fresh.inspect("test", "before", [book])).rejects.toThrow("UnknownTag");
    const [entry] = await openHistory(reopened).inspect("test", "before", [book]);
    expect(entry.pin).toEqual(pin);
    expect(entry.state.cells).toEqual([]);
  } finally {
    reopened.close();
  }
});
