import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryCoordinator, createSheetAdapter, defaultTrayContext, openTray,
  type EngineAdapter, type LinkOptions, type TrayOptions,
} from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { deckEdits, memoCurrencyEdits, memoEdits, wasm, whole } from "./harness.js";

const guests = { ...wasm(), sheet: loadSheetWasm("tier3_full") };
const set = (row: number, input: string, col = 1) => ({ op: "set", sheetId: 1, row, col, input });

describe.each(["memory", "sqlite"])("%s publication evidence", backend => {
  let dir: string | undefined;
  let shared: ReturnType<typeof createMemoryCoordinator>;
  let memory: MemoryStorage;
  const clients = new Set<() => void>();
  beforeEach(() => {
    if (backend === "sqlite") dir = mkdtempSync(join(tmpdir(), "tray-publication-"));
    shared = createMemoryCoordinator();
    memory = new MemoryStorage();
  });
  afterEach(() => {
    for (const close of clients) close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function open(options: Partial<TrayOptions> = {}) {
    const file = dir ? createSqliteStore({ path: join(dir, "test.sqlite") }) : undefined;
    const coordinator = file ? createSqliteCoordinator(file) : shared;
    const tray = await openTray({ wasm: guests, storage: file ?? memory, coordinator, ...options }).catch(error => {
      file?.close();
      throw error;
    });
    function close() {
      tray.close();
      file?.close();
      clients.delete(close);
    }
    clients.add(close);
    return { tray, coordinator, close };
  }

  it("checks source units before formatting and records output checks with exact pins", async () => {
    const { tray, coordinator, close } = await open();
    const source = await tray.create("sheet", "source", { edits: [set(1, "12")] });
    const memo = await tray.create("doc", "memo", { edits: memoEdits() });
    const opts = { transform: "currency:USD", expect: { type: "number", min: "0" } } as const;
    const accepted = await tray.link(source.cell("A1"), memo.slot("revenue"), {
      ...opts, id: "currency", policy: { onError: "block" }, expectOutput: { type: "text" },
    });
    expect(accepted.publishable).toBe(true);
    expect(await memo.read("revenue")).toEqual({ kind: "text", value: "USD 12.00" });
    const decision = coordinator.read().overlay.decisions.currency!;
    expect(decision).toMatchObject({
      action: "pass", good: true, sourcePin: await source.host.pin(), targetPin: await memo.host.pin(),
      output: await memo.read("revenue"), targetHints: { expected: "text" },
      policyVersion: expect.any(String), mappingVersion: expect.any(String),
    });
    await tray.link(source.cell("A1"), memo.slot("status"), { ...opts, expectOutput: { type: "number" } });
    close();
    const cold = await open();
    const status = await cold.tray.status();
    expect(status).toMatchObject({ settled: true, publishable: false, health: "failed" });
    expect(status.findings).toContainEqual(expect.objectContaining({
      issuer: "mayotray.link", code: "TypeMismatch", origin: { doc: "memo", kit: "doc", tx: "3" },
      subject: { resource: { namespace: "mayotray.doc", segments: ["slot", "status"] } },
    }));
  });

  it("blocks on passed upstream findings, including formula dependencies, and recovers", async () => {
    const { tray } = await open();
    const source = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const dest = await tray.create("sheet", "dest", { edits: [set(1, "=B1+1", 3)] });
    const third = await tray.create("sheet", "third");
    await tray.link(source.cell("A1"), dest.cell("B1"), { id: "limit", expect: { max: "10" } });
    const blocked = await tray.link(dest.cell("B1"), third.cell("C1"), { id: "copy", policy: { onError: "block" } });
    expect(blocked.failed).toMatchObject([{ linkId: "copy", code: "PolicyBlocked" }]);
    const inherited = blocked.findings.find(f => f.origin.doc === "third" && f.code === "OutOfRange");
    expect(inherited?.subject).toEqual(third.cell("C1").element);
    expect(inherited?.via).toMatchObject([
      { linkId: "limit", generation: expect.any(String), sourcePin: await source.host.pin(), targetPin: await dest.host.pin() },
      { linkId: "copy", generation: expect.any(String), sourcePin: await dest.host.pin(), targetPin: await third.host.pin() },
    ]);
    expect(await third.read("C1")).toEqual({ kind: "blank" });
    const derived = await tray.link(dest.cell("C1"), third.cell("D1"), { id: "derived", policy: { onError: "block" } });
    expect(derived.failed.map(item => item.linkId).sort()).toEqual(["copy", "derived"]);
    expect(await third.read("D1")).toEqual({ kind: "blank" });
    expect((await source.set("A1", "9")).publishable).toBe(true);
    expect(await third.read("D1")).toEqual(await dest.read("C1"));
    expect(await third.read("C1")).toEqual(await source.read("A1"));
  });

  it("applies source policy before a failing transform and keeps the last verified good value", async () => {
    const { tray, coordinator, close } = await open({ policy: { onError: "hold" } });
    const src = await tray.create("sheet", "src", { edits: [set(1, "7")] });
    const dst = await tray.create("sheet", "dst");
    await tray.link(src.cell("A1"), dst.cell("A1"), { id: "net", transform: "i64", expect: { type: "number" } });
    const goodPin = await dst.host.pin();
    const status = await src.set("A1", "other");
    expect(status).toMatchObject({ settled: true, failed: [], stale: ["net"], publishable: false });
    expect(status.findings.map(item => item.code)).toContain("TypeMismatch");
    expect(await dst.host.pin()).toEqual(goodPin);
    expect(coordinator.read().overlay.decisions.net).not.toHaveProperty("output");
    close();
    await expect(open({ policy: { onError: "pass" } })).rejects.toMatchObject({ code: "PolicyMismatch" });
    const cold = await open();
    const live = await cold.tray.create("sheet", "src");
    const target = await cold.tray.create("sheet", "dst");
    expect(await cold.tray.settle()).toMatchObject({ settled: true, stale: ["net"] });
    expect((await live.set("A1", "8")).publishable).toBe(true);
    await target.set("A1", "99");
    const drift = await live.set("A1", "bad");
    expect(drift.failed).toMatchObject([{ linkId: "net", code: "PolicyBlocked" }]);
    expect(cold.coordinator.read().overlay.decisions.net?.lastGood).toBeUndefined();
    expect((await live.set("A1", "9")).publishable).toBe(true);
  });

  it("re-evaluates a downstream value when its upstream link is removed", async () => {
    const { tray } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "7")] });
    const mid = await tray.create("sheet", "mid");
    const dst = await tray.create("sheet", "dst");
    await tray.link(src.cell("A1"), mid.cell("A1"), { id: "price", expect: { max: "5" } });
    await tray.link(mid.cell("A1"), dst.cell("A1"));
    expect(await tray.canPublish("dst")).toBe(false);
    await tray.unlink("price");
    expect(await tray.canPublish("dst")).toBe(true);
    expect((await tray.status()).findings).toEqual([]);
    expect(await dst.read("A1")).toEqual(await src.read("A1"));
    expect((await mid.set("A1", "4")).publishable).toBe(true);
  });

  it("routes real slide overflows and both absent and blank Doc fallbacks", async () => {
    const { tray } = await open();
    const source = await tray.create("sheet", "src", { edits: [set(1, "x".repeat(500))] });
    const deck = await tray.create("slides", "deck", { edits: deckEdits("Q1") });
    const memo = await tray.create("doc", "memo", { edits: memoEdits() });
    await tray.link(source.cell("A1"), deck.slot("check"));
    await tray.link(source.cell("A2"), memo.slot("revenue"));
    const status = await tray.link(deck.slot("check"), memo.slot("status"), { policy: { onError: "block" } });
    expect(status.failed[0]?.code).toBe("PolicyBlocked");
    expect(await memo.read("status")).toEqual({ kind: "blank" });
    expect(status.findings.filter(item => item.code === "FallbackUsed")).toHaveLength(2);
    const issue = status.findings.find(item => item.code === "text_overflow" && item.origin.doc === "deck");
    expect(issue).toMatchObject({
      subject: { resource: { segments: ["slides", "cover", "elements", "check"] } },
      affectedSelectors: [deck.slot("check").element],
    });
    const carried = status.findings.find(item => item.code === "text_overflow" && item.origin.doc === "memo");
    expect(carried?.subject).toEqual({ resource: { namespace: "mayotray.doc", segments: ["slot", "status"] } });
  });

  it("does not forge a hold, including no-good and then warning-held to error-passed", async () => {
    const { tray, coordinator, close } = await open();
    const source = await tray.create("sheet", "source", { edits: [set(1, "=1/0")] });
    const deck = await tray.create("slides", "deck", { edits: deckEdits("Plan") });
    const initial = await deck.host.pin();
    let failures = 0;
    tray.handle({ types: ["deliveryFailed"] }, () => { failures++; });
    const held = await tray.link(source.cell("A1"), deck.slot("check"), {
      id: "constructor", policy: { onError: "hold" },
    });
    expect(held.stale).toEqual(["constructor"]);
    expect(held.findings.some(item => item.code === "ValueStale")).toBe(true);
    expect(held.failed[0]?.code).toBe("PolicyBlocked");
    expect(await deck.host.pin()).toEqual(initial);
    await tray.settle();
    expect(failures).toBe(1);
    await source.set("A1", "15");
    const goodSource = await source.host.pin();
    const goodTarget = await deck.host.pin();
    const last = tray.registry().cursors[0]!.lastApplied;
    const bad = await source.set("A1", "=1/0");
    expect(bad).toMatchObject({ settled: true, stale: ["constructor"], publishable: false });
    expect(tray.registry().cursors[0]).toMatchObject({ lastApplied: last, observedThrough: { tx: "3" } });
    expect(await deck.host.pin()).toEqual(goodTarget);
    expect((await deck.host.read()).state).toMatchObject({ slots: [{ slotKey: "check", sourceRev: { tx: "2" } }] });
    expect(coordinator.read().overlay.decisions["constructor"]).toMatchObject({
      action: "hold", observedBadRev: { tx: "3" }, lastGood: { sourcePin: goodSource, targetPin: goodTarget },
    });
    await tray.unlink("constructor");
    await source.set("A1", "16");
    await tray.link(source.cell("A1"), deck.slot("check"), {
      id: "__proto__", policy: { onError: "pass", onWarning: "hold" },
    });
    expect((await source.set("A1", "=D1")).stale).toEqual(["__proto__"]);
    expect((await source.set("A1", "=1/0")).stale).toEqual([]);
    close();
    const cold = await open();
    expect(await cold.tray.open("deck").read("check")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
    expect((await cold.tray.status()).stale).toEqual([]);
  });

  it("pins a single cut and scopes strict publication to the upstream closure", async () => {
    let change: (() => Promise<unknown>) | undefined;
    const adapter = createSheetAdapter(guests.sheet);
    const wrapped: EngineAdapter = { ...adapter, open(doc, store) {
      const original = adapter.open(doc, store);
      return { ...original, async audit(at) {
        if (doc === "src" && change) {
          const run = change;
          change = undefined;
          await run();
        }
        return original.audit!(at);
      } };
    } };
    const { tray } = await open({ adapters: [wrapped] });
    const source = await tray.create("sheet", "src", { edits: [set(1, "1")] });
    const target = await tray.create("sheet", "out");
    await tray.link(source.cell("A1"), target.cell("B1"));
    const prior = await source.host.pin();
    change = () => source.host.apply({ requestId: "between", baseTx: "1", edits: [set(1, "=1/0")] });
    const status = await tray.status();
    expect(status.pins).toEqual([await target.host.pin(), prior]);
    expect(status).toMatchObject({ settled: true, publishable: true, findings: [] });
    expect(await tray.canPublish("out")).toBe(false);
    await source.set("A1", "1");
    await tray.create("sheet", "other", { edits: [set(1, "=D1")] });
    expect(await tray.status()).toMatchObject({ settled: true, health: "degraded", publishable: false });
    expect(await tray.canPublish("out", "strict")).toBe(true);
    expect(await tray.canPublish("other", "strict")).toBe(false);
    expect(await tray.canPublish(undefined, "allowWarnings")).toBe(true);
    await source.set("A1", "=D1");
    expect(await tray.canPublish("out", "strict")).toBe(false);
    expect(await tray.canPublish("out", "allowWarnings")).toBe(true);
    await source.set("A1", "#CIRC!");
    expect(await tray.canPublish("out", "allowWarnings")).toBe(false);
    await expect(tray.canPublish("missing")).rejects.toMatchObject({ code: "UnknownDocument" });
  });

  it("guards deltas, reuses the same context and base, and refuses bad derived writes", async () => {
    let samples = 0;
    const { tray } = await open({ sampleContext: () => ({ ...defaultTrayContext, clockMs: String(++samples) }) });
    const protectedSheet = await tray.create("sheet", "protected", {
      edits: [set(1, "=1/0"), set(2, "=1/0")], policy: { refuseOnError: true },
    });
    await protectedSheet.set("B2", "20", "one");
    await protectedSheet.set("A1", "1");
    await protectedSheet.set("B2", "20", "one");
    expect((await protectedSheet.host.head()).tx).toBe("3");
    await expect(protectedSheet.set("B1", "=A2")).rejects.toMatchObject({ code: "EditRefused" });
    const strict = await tray.create("sheet", "strict", { edits: [set(1, "=1/0")], policy: { refuseOnError: "clean" } });
    await expect(strict.set("B2", "20")).rejects.toMatchObject({ code: "EditRefused" });
    const model = await tray.create("sheet", "volatile", { policy: { refuseOnError: true } });
    const before = samples;
    await model.set("B1", "1");
    expect(samples).toBe(before + 1);
    await expect(model.set("A1", "=IF(RAND()>0.6250940012102271,1,1/0)")).rejects.toMatchObject({ code: "EditRefused" });
    expect(samples).toBe(before + 2);
    expect((await model.host.head()).tx).toBe("1");
    const refused = await tray.link(protectedSheet.cell("A2"), model.cell("A1"));
    expect(refused.failed[0]?.code).toBe("EditRefused");
    expect(await model.read("A1")).toEqual({ kind: "blank" });
  });

  it("checks large integers in output units, rejects nonfinite observations and invalid declarations atomically", async () => {
    const { tray } = await open();
    const source = await tray.create("sheet", "src", { edits: [set(1, '="9007199254740993"')] });
    const memo = await tray.create("doc", "memo", { edits: [whole] });
    for (const invalid of [
      { expect: { min: 3, max: 2 } }, { expect: { type: "num" } }, { expect: { type: "text", max: "10" } },
      { expect: { max: Infinity } }, { expect: { min: NaN } }, { expect: { max: 9007199254740992 } },
      { policy: { onError: "blok" } }, { policy: { onWarning: undefined } }, { policy: { refuseOnError: true } },
    ]) {
      await expect(tray.install({ links: [
        { source: { doc: "src", cell: "A1" }, target: { doc: "src", cell: "B1" } },
        { source: { doc: "src", cell: "A1" }, target: { doc: "memo", slot: "net" }, ...invalid as LinkOptions },
      ] })).rejects.toThrow();
      expect(tray.registry().links).toEqual([]);
    }
    const status = await tray.link(source.cell("A1"), memo.slot("net"), {
      transform: "i64", expectOutput: { type: "integer", max: "9007199254740992" }, policy: { onError: "block" },
    });
    expect(status.findings).toContainEqual(expect.objectContaining({ code: "OutOfRange", detail: "9007199254740993" }));
    expect(await memo.read("net")).toEqual({ kind: "blank" });
    for (const value of ["7ff8000000000000", "7ff0000000000000", "fff0000000000000"]) {
      const scalar = { kind: "floatBits", value } as const;
      expect(() => tray.planner.evaluatePolicy({
        link: tray.registry().links[0]!, source: scalar, output: scalar, findings: [], policy: {},
      })).toThrow("InvalidRequest");
    }
  });

  it("rejects edited targets, template drift, and missing historical decisions without remapping", async () => {
    const { tray, coordinator, close } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const memo = await tray.create("doc", "memo", { edits: memoCurrencyEdits() });
    await tray.link(src.cell("A1"), memo.slot("net"), { id: "limit", expectOutput: { max: "2000" } });
    expect(await tray.canPublish("memo")).toBe(true);
    await memo.host.apply({ requestId: "template", baseTx: "2", edits: [whole] });
    expect(await tray.canPublish("memo")).toBe(false);
    await src.set("B1", "unrelated");
    await memo.host.apply({ requestId: "edit", baseTx: "3", edits: [{ op: "bind", slot: {
      slotKey: "net", sourceDoc: "src", sourceRev: await src.host.head(), value: { kind: "i64Decimal", value: "120000" },
    } }] });
    const state = structuredClone(coordinator.read());
    delete state.overlay.decisions.limit;
    coordinator.saveRegistry(state.registry, state.version, { overlay: state.overlay });
    close();
    const cold = await open();
    const status = await cold.tray.settle();
    expect(status.publishable).toBe(false);
    expect(status.findings.map(item => item.code)).toContain("ExpectationUnchecked");
    expect(await cold.tray.open("memo").read("net")).toEqual({ kind: "i64Decimal", value: "120000" });
  });

  it("rechecks output units if a template is replaced during a delivery", async () => {
    const { tray, coordinator } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const memo = await tray.create("doc", "memo", { edits: [whole] });
    const apply = memo.host.apply;
    vi.spyOn(memo.host, "apply").mockImplementationOnce(async command => {
      await apply({ requestId: "change-template", baseTx: "1", edits: memoCurrencyEdits() });
      return apply(command);
    });
    const status = await tray.link(src.cell("A1"), memo.slot("net"), {
      id: "cash", expectOutput: { max: "20" }, policy: { onError: "block" },
    });
    expect(status.failed).toMatchObject([{ code: "PolicyBlocked", deadLetter: true }]);
    expect(status.pending).toEqual([]);
    expect(status.findings).toContainEqual(expect.objectContaining({ code: "OutOfRange", detail: "1200" }));
    expect(coordinator.read().overlay.decisions.cash?.targetHints.expected).toBe("currency_minor");
    expect(await memo.read("net")).toEqual({ kind: "blank" });
  });

  it("recovers a committed pass between holds without rolling back a newer good value", async () => {
    const { tray, coordinator, close } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const dst = await tray.create("sheet", "dst");
    await tray.link(src.cell("A1"), dst.cell("A1"), { id: "cash", expect: { max: "20" }, policy: { onError: "hold" } });
    expect((await src.set("A1", "30")).stale).toEqual(["cash"]);
    const save = vi.spyOn(coordinator, "saveRegistry").mockImplementationOnce(() => { throw new Error("interrupted"); });
    await expect(src.set("A1", "14")).rejects.toThrow("interrupted");
    save.mockRestore();
    const targetPin = await dst.host.pin();
    const sourcePin = await src.host.pin();
    expect(await dst.read("A1")).toEqual(await src.read("A1"));
    expect(coordinator.pending()).toHaveLength(1);
    close();
    const cold = await open();
    expect(await cold.tray.settle()).toMatchObject({ pending: [], publishable: true });
    const live = await cold.tray.create("sheet", "src");
    expect((await live.set("A1", "40")).stale).toEqual(["cash"]);
    expect(await cold.tray.host("dst").pin()).toEqual(targetPin);
    expect(cold.coordinator.read().overlay.decisions.cash?.lastGood).toMatchObject({ sourcePin, targetPin });
  });

  it("keeps pending evidence immutable, including nested decisions, and survives replay", async () => {
    const { tray, coordinator } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const dst = await tray.create("sheet", "dst");
    vi.spyOn(dst.host, "apply").mockRejectedValueOnce({ code: "ResourceExhausted" });
    const first = await tray.link(src.cell("A1"), dst.cell("B1"), { expect: { max: "10" } });
    for (const pending of [first.pending, (await tray.status()).pending, coordinator.pending(), coordinator.read().pending]) {
      expect(Object.isFrozen(pending)).toBe(true);
      expect(Object.isFrozen(pending[0]?.policyResult?.findings[0]?.subject)).toBe(true);
      expect(() => Object.assign(pending[0]!.policyResult!.findings, { length: 0 })).toThrow();
      expect(() => Object.assign(pending[0]!.policyResult!.output!, { value: "99" })).toThrow();
    }
    const status = await tray.settle();
    expect(status).toMatchObject({ settled: true, pending: [], publishable: false, health: "failed" });
    expect(status.findings.map(item => item.code)).toContain("OutOfRange");
    expect(await dst.read("B1")).toEqual(await src.read("A1"));
  });

  it("does not replay an unversioned pending decision or trust a missing policy binding", async () => {
    const { tray, coordinator, close } = await open();
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const dst = await tray.create("sheet", "dst");
    await tray.link(src.cell("A1"), dst.cell("A1"), { id: "price", expect: { max: "30" } });
    const state = structuredClone(coordinator.read());
    delete state.overlay.bindings.price;
    coordinator.saveRegistry(state.registry, state.version, { overlay: state.overlay });
    expect(await tray.canPublish("dst")).toBe(false);
    expect((await tray.status()).findings.map(item => item.code)).toContain("ExpectationUnchecked");
    await tray.unlink("price");
    vi.spyOn(dst.host, "apply").mockRejectedValueOnce({ code: "ResourceExhausted" });
    await tray.link(src.cell("A1"), dst.cell("A1"), { id: "next" });
    const legacy = structuredClone(coordinator.read().pending[0]!);
    delete legacy.policyResult;
    coordinator.stage(legacy, coordinator.version());
    close();
    await expect(open()).rejects.toMatchObject({ code: "UnsupportedCoordinatorSchema" });
  });

  it("isolates handlers, fails filters closed, and dispatches clear on unlink outside the lock", async () => {
    const errors: unknown[] = [];
    const { tray, coordinator } = await open({ onHandlerError: error => { errors.push(error); } });
    const src = await tray.create("sheet", "src", { edits: [set(1, "12")] });
    const dst = await tray.create("sheet", "dst");
    const seen: string[] = [];
    const filtered = vi.fn();
    tray.handle({ codes: ["Other"], docs: ["other"] }, filtered);
    const poison = tray.handle({}, async event => {
      await tray.status();
      if (event.type === "findingRaised") Object.assign(event.finding, { detail: undefined });
      if (event.type === "settled") Object.assign(event.status, { publishable: true });
    });
    tray.handle({ codes: ["OutOfRange"], docs: ["dst"] }, event => { seen.push(event.type); });
    const first = await tray.link(src.cell("A1"), dst.cell("B1"), { id: "limit", expect: { max: "10" } });
    expect(first.publishable).toBe(false);
    expect(errors).toHaveLength(2);
    expect(coordinator.read().overlay.findings[0]?.code).toBe("OutOfRange");
    expect(Object.isFrozen(coordinator.read().overlay.findings[0]?.subject)).toBe(true);
    poison.unsubscribe();
    await tray.unlink("limit");
    expect(seen).toEqual(["findingRaised", "findingCleared"]);
    expect((await src.set("A1", "7")).publishable).toBe(true);
    await tray.link(src.cell("A1"), dst.cell("B1"), {
      id: "block", expect: { max: "1" }, policy: { onError: "block" },
    });
    expect(filtered).not.toHaveBeenCalled();
    await tray.unlink("block");
    let count = 0;
    tray.handle({ types: ["settled"] }, async () => { count++; await tray.settle(); });
    await tray.settle();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(16);
    expect(errors.at(-1)).toMatchObject({ code: "HandlerLoop" });
  });

  it("bounds unawaited feedback without dropping independent batches", async () => {
    const stop = Promise.withResolvers<unknown>();
    const { tray } = await open({ onHandlerError: error => { stop.resolve(error); } });
    expect(() => tray.handle({ docs: "other" as never }, () => {})).toThrow("InvalidRequest");
    let count = 0;
    const listener = tray.handle({ types: ["settled"] }, () => {
      if (++count < 20) void tray.settle();
      else stop.resolve("unbounded");
    });
    await tray.settle();
    expect(await stop.promise).toMatchObject({ code: "HandlerLoop" });
    listener.unsubscribe();
    expect(count).toBe(16);
    let independent = 0;
    tray.handle({ types: ["settled"] }, () => { independent++; });
    await Promise.all(Array.from({ length: 20 }, () => tray.settle()));
    expect(independent).toBe(20);
  });

  it("keeps two empty-read causes independent and makes missing or denied audits explicit", async () => {
    const adapter = createSheetAdapter(guests.sheet);
    const wrapped: EngineAdapter = { ...adapter, open(doc, store) {
      const original = adapter.open(doc, store);
      if (doc === "missing") delete original.audit;
      if (doc === "denied") original.audit = async () => { throw { code: "Forbidden" }; };
      if (doc === "truncated") original.audit = async () => ({
        version: 1, coverage: { kind: "truncated", bound: 1024, reason: "FindingCount" }, findings: [],
      });
      return original;
    } };
    const { tray } = await open({ adapters: [wrapped] });
    const src = await tray.create("sheet", "src");
    const changes: string[] = [];
    tray.handle({ codes: ["FormulaReadsEmpty"] }, event => { changes.push(event.type); });
    const first = await src.set("A1", "=B1+C1");
    expect(new Set(first.findings.map(item => item.causeKey)).size).toBe(2);
    await src.set("B1", "1");
    expect(changes).toEqual(["findingRaised", "findingRaised", "findingCleared"]);
    await tray.create("sheet", "missing", { edits: [set(1, "=1/0")] });
    await tray.create("sheet", "denied");
    await tray.create("sheet", "truncated");
    const status = await src.set("C1", "2");
    expect(status).toMatchObject({ health: "failed", publishable: false, coverage: {
      src: { kind: "complete" }, missing: { kind: "incomplete", reason: "AuditUnavailable" },
      denied: { kind: "incomplete", reason: "Forbidden" },
      truncated: { kind: "truncated", bound: 1024, reason: "FindingCount" },
    } });
    expect(await tray.canPublish("src")).toBe(true);
    expect(await tray.canPublish("truncated", "allowWarnings")).toBe(false);
  });
});

it("rejects legacy policy storage before it can replay old commands", async () => {
  const coordinator = createMemoryCoordinator();
  await expect(openTray({ wasm: guests, coordinator: { ...coordinator, saveRegistry(_state) {} } }))
    .rejects.toMatchObject({ code: "UnsupportedCoordinator" });
  using storage = createSqliteStore({ path: ":memory:" });
  createSqliteCoordinator(storage);
  const row = storage.database.prepare("SELECT overlay FROM mayotray_tray_registry WHERE id = 1").get()!;
  const overlay = parseCanonical(String(row.overlay)) as Record<string, unknown>;
  storage.database.prepare("UPDATE mayotray_tray_registry SET overlay = ? WHERE id = 1")
    .run(canonical({ ...overlay, schema: 1 }));
  await expect(openTray({ wasm: guests, storage, coordinator: createSqliteCoordinator(storage) }))
    .rejects.toMatchObject({ code: "UnsupportedCoordinatorSchema" });
});
