import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage, type SealedSlice } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { LinkRefusal } from "@mayotray/link";
import { createWorkbook, type Snapshot } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryCoordinator, createSheetAdapter, defaultTrayContext, openTray,
  type DeliveryAction, type EngineAdapter, type HandlerEvent, type SheetHandle, type Tray, type TrayOptions, type TrayStatus,
} from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { memoEdits, wasm } from "./harness.js";

const guests = { ...wasm(), sheet: loadSheetWasm("tier3_full") };
const set = (row: number, input: string, col = 1) => ({ op: "set", sheetId: 1, row, col, input });
const number = (value: number) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return { kind: "floatBits", value: view.getBigUint64(0).toString(16).padStart(16, "0") };
};

/** What a reader learns from a status, without the revisions and generations that depend on how it was reached. */
function meaning(status: TrayStatus) {
  const { settled, health, publishable, stale, coverage, pending, findings, failed, cut } = status;
  return {
    settled, health, publishable, stale, coverage, pending, cut: [cut.settled, cut.consistent],
    failed: failed.map(({ linkId, code, class: kind, deadLetter }) => ({ linkId, code, kind, deadLetter })),
    findings: findings.map(({ origin, via, ...item }) =>
      ({ ...item, origin: origin.doc, via: via?.map(hop => hop.linkId) })),
  };
}

describe.each(["memory", "sqlite"])("%s consistency", backend => {
  let dir: string | undefined;
  let memory: MemoryStorage;
  let shared: ReturnType<typeof createMemoryCoordinator>;
  let files = 0;
  const clients = new Set<() => void>();
  beforeEach(() => {
    if (backend === "sqlite") dir = mkdtempSync(join(tmpdir(), "tray-consistency-"));
    memory = new MemoryStorage();
    shared = createMemoryCoordinator();
  });
  afterEach(() => {
    for (const close of clients) close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function open(options: Partial<TrayOptions> = {}, name = "main") {
    const file = dir ? createSqliteStore({ path: join(dir, `${name}.sqlite`) }) : undefined;
    const fresh = name !== "main";
    const storage = file ?? (fresh ? new MemoryStorage() : memory);
    const coordinator = file ? createSqliteCoordinator(file) : fresh ? createMemoryCoordinator() : shared;
    const tray = await openTray({ wasm: guests, storage, coordinator, ...options });
    function close() {
      tray.close();
      file?.close();
      clients.delete(close);
    }
    clients.add(close);
    return { tray, coordinator, storage, close };
  }
  const isolated = (options?: Partial<TrayOptions>) => open(options, `tray-${files++}`);

  function flaky(doc: string) {
    const control = { fail: 0 };
    const adapter = createSheetAdapter(guests.sheet);
    const wrapped: EngineAdapter = { ...adapter, open(name, store) {
      const opened = adapter.open(name, store);
      const audit = opened.audit!;
      return name !== doc ? opened : { ...opened, async audit(at) {
        if (control.fail-- > 0) throw new Error("storage busy");
        return audit(at);
      } };
    } };
    return { control, adapters: [wrapped] };
  }

  it("leaves no document policy behind when create fails", async () => {
    const { tray, coordinator, close } = await open();
    const bad = [{ ...set(1, "1"), sheetId: 9 }];
    await expect(tray.create("sheet", "doc", { edits: bad, policy: { refuseOnError: true } }))
      .rejects.toMatchObject({ code: "InvalidEdit" });
    expect(coordinator.read()).toMatchObject({ initializing: [], overlay: { documents: {} } });
    await tray.create("sheet", "doc", { edits: [set(1, "1")] });
    close();
    const cold = await open();
    const doc = await cold.tray.create("sheet", "doc");
    await doc.set("A1", "=1/0");
    expect(await doc.read("A1")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  });

  it("applies a policy only once an interrupted setup completes", async () => {
    let busy = true;
    const authorize = ({ action }: { action: string }) => {
      if (busy && action === "apply") throw new Error("interrupted");
      return true;
    };
    const { tray, coordinator, close } = await open({ authorize });
    const init = { edits: [set(1, "1")], policy: { refuseOnError: true } } as const;
    await expect(tray.create("sheet", "doc", init)).rejects.toThrow("interrupted");
    expect(coordinator.read().overlay.documents).toEqual({});
    await expect(tray.create("sheet", "doc", { policy: { refuseOnError: "clean" } })).rejects.toMatchObject({ code: "PolicyMismatch" });
    close();
    busy = false;
    const cold = await open({ authorize });
    const doc = await cold.tray.create("sheet", "doc", init);
    await expect(doc.set("A1", "=1/0")).rejects.toMatchObject({ code: "EditRefused" });
  });

  it("returns the receipt of a guarded edit after its history is compacted", async () => {
    let clock = 0;
    const sampleContext = () => ({ ...defaultTrayContext, clockMs: String(++clock) });
    const { tray, storage, close } = await open({ sampleContext });
    const doc = await tray.create("sheet", "doc", { policy: { refuseOnError: true } });
    await doc.set("A1", "1", "first");
    await doc.set("A2", "2", "second");
    await doc.set("A3", "3", "third");
    const archive = new Map<string, SealedSlice<Snapshot>>();
    const book = createWorkbook({
      module: guests.sheet, doc: "doc", storage, actor: "local",
      archive: {
        async put(key, value) { archive.set(key, value); },
        async get(key) { return archive.get(key) ?? null; },
      },
    });
    await book.seal("3");
    await book.compact("3");
    await expect(storage.range("doc", "0", "1")).rejects.toMatchObject({ code: "BelowFloor" });
    expect(await doc.set("A1", "1", "first")).toMatchObject({ settled: true });
    close();
    const cold = await open({ sampleContext });
    const live = await cold.tray.create("sheet", "doc");
    expect(await live.set("A2", "2", "second")).toMatchObject({ settled: true });
    await expect(live.set("A2", "9", "second")).rejects.toMatchObject({ code: "RequestMismatch" });
    expect((await live.host.head()).tx).toBe("3");
  });

  it("holds after a transient failure at the same revision without stopping other links", async () => {
    const { control, adapters } = flaky("s");
    const { tray, close } = await open({ adapters });
    const s = await tray.create("sheet", "s", { edits: [set(1, "5")] });
    const t = await tray.create("sheet", "t");
    const other = await tray.create("sheet", "other", { edits: [set(1, "1")] });
    const sink = await tray.create("sheet", "sink");
    await tray.link(s.cell("A1"), t.cell("A1"), { id: "L", expect: { max: 10 }, policy: { onError: "hold" } });
    await tray.link(other.cell("A1"), sink.cell("A1"), { id: "Z" });
    control.fail = 1;
    expect((await s.set("A1", "50")).failed).toMatchObject([{ linkId: "L", code: "AuditIncomplete", deadLetter: false }]);
    expect(await tray.settle()).toMatchObject({ settled: true, failed: [], stale: ["L"] });
    await other.set("A1", "2");
    expect(await sink.read("A1")).toEqual(number(2));
    close();
    const cold = await open();
    expect(await cold.tray.settle()).toMatchObject({ settled: true, stale: ["L"] });
    expect(await cold.tray.open("t").read("A1")).toEqual(number(5));
  });

  it("keeps a planner refusal inside the link that caused it", async () => {
    const { tray } = await open();
    const s = await tray.create("sheet", "s", { edits: [set(1, "5"), set(2, "1")] });
    const t = await tray.create("sheet", "t");
    await tray.link(s.cell("A1"), t.cell("A1"), { id: "L", expect: { max: 10 }, policy: { onError: "hold" } });
    await tray.link(s.cell("A2"), t.cell("A2"), { id: "Z" });
    const held = vi.spyOn(tray.planner, "ackHeld").mockImplementation(() => { throw new LinkRefusal("InvalidRequest"); });
    expect((await s.set("A1", "50")).failed).toMatchObject([{ linkId: "L", code: "InvalidRequest" }]);
    await s.set("A2", "2");
    expect(await t.read("A2")).toEqual(number(2));
    held.mockRestore();
    expect((await s.set("A1", "60")).stale).toEqual(["L"]);
  });

  it.each(["hold", "block"] as const)("applies onWarning: %s when only the findings change", async onWarning => {
    const { tray } = await open();
    const s = await tray.create("sheet", "s", { edits: [set(1, "0"), set(1, "=A1+0", 2)] });
    const t = await tray.create("sheet", "t");
    const stale: string[] = [];
    tray.handle({ types: ["valueStale"] }, event => { if (event.type === "valueStale") stale.push(event.linkId); });
    const clean = await tray.link(s.cell("B1"), t.cell("A1"), { id: "D", policy: { onWarning } });
    expect(clean.publishable).toBe(true);
    const head = await t.host.head();
    const withheld = await s.set("A1", "");
    expect(withheld.publishable).toBe(false);
    expect(withheld.stale).toEqual(onWarning === "hold" ? ["D"] : []);
    expect(withheld.failed.map(item => item.code)).toEqual(onWarning === "hold" ? [] : ["PolicyBlocked"]);
    expect(stale).toEqual(withheld.stale);
    expect(await tray.canPublish("t", "allowWarnings")).toBe(false);
    expect(meaning(await tray.settle())).toEqual(meaning(withheld));
    expect(meaning(await s.set("C9", "1"))).toEqual(meaning(withheld));
    expect(await t.host.head()).toEqual(head);
    expect(meaning(await s.set("A1", "0"))).toEqual(meaning(clean));
  });

  it("clears inherited findings when the source is repaired without a new value", async () => {
    const { tray } = await open();
    const s = await tray.create("sheet", "s", { edits: [set(1, "=A1+0", 2)] });
    const t = await tray.create("sheet", "t");
    const warned = await tray.link(s.cell("B1"), t.cell("A1"), { id: "D" });
    expect(warned.findings.map(item => item.origin.doc)).toContain("t");
    const head = await t.host.head();
    const events: HandlerEvent["type"][] = [];
    tray.handle({ docs: ["t"] }, event => { events.push(event.type); });
    expect(await s.set("A1", "0")).toMatchObject({ publishable: true, findings: [] });
    expect(events).toEqual(["findingCleared"]);
    expect(await t.host.head()).toEqual(head);
  });

  it.each(["hold", "block"] as const)("re-evaluates onError: %s across hops in both directions", async onError => {
    const { tray } = await open();
    const x = await tray.create("sheet", "x", { edits: [set(1, "5")] });
    const s = await tray.create("sheet", "s", { edits: [set(1, '=IF(A1>0,"pos","neg")', 2)] });
    const t = await tray.create("sheet", "t");
    await tray.link(x.cell("A1"), s.cell("A1"), { id: "U", expect: { max: 10 } });
    const clean = await tray.link(s.cell("B1"), t.cell("A1"), { id: "D", policy: { onError } });
    expect(clean.publishable).toBe(true);
    const bad = await x.set("A1", "50");
    expect([...bad.stale, ...bad.failed.map(item => item.linkId)]).toEqual(["D"]);
    expect(meaning(await x.set("A1", "5"))).toEqual(meaning(clean));
  });

  it.each(["hold", "block"] as const)("withholds (%s) a delivered revision when an upstream decision alone changes", async onWarning => {
    const { tray, close } = await open();
    const x = await tray.create("sheet", "x", { edits: [set(1, "0"), set(1, "=A1+0", 2)] });
    const s = await tray.create("sheet", "s");
    const t = await tray.create("sheet", "t");
    await tray.link(x.cell("B1"), s.cell("A1"), { id: "U" });
    const clean = await tray.link(s.cell("A1"), t.cell("A1"), { id: "D", policy: { onWarning } });
    const heads = [await s.host.head(), await t.host.head()];
    const withheld = await x.set("A1", "");
    expect([...withheld.stale, ...withheld.failed.map(item => item.linkId)]).toEqual(["D"]);
    expect(withheld.publishable).toBe(false);
    expect(withheld.findings.map(item => item.code)).not.toContain("ExpectationUnchecked");
    close();
    const cold = await open();
    expect(meaning(await cold.tray.settle())).toEqual(meaning(withheld));
    const live = await cold.tray.create("sheet", "x");
    expect(meaning(await live.set("A1", "0"))).toEqual(meaning(clean));
    expect([await cold.tray.host("s").head(), await cold.tray.host("t").head()]).toEqual(heads);
  });

  it("reaches the same status whatever order the edits arrive in", async () => {
    type Step = ["x" | "s", string, string];
    const policies: [DeliveryAction, DeliveryAction][] = [["pass", "pass"], ["pass", "hold"], ["hold", "block"], ["block", "pass"]];
    async function build(onError: DeliveryAction, onWarning: DeliveryAction) {
      const { tray, close } = await isolated();
      const docs = {
        x: await tray.create("sheet", "x", { edits: [set(1, "5"), set(2, "0"), set(1, "=A1+A2", 2)] }),
        s: await tray.create("sheet", "s", { edits: [set(5, "0", 4), set(1, '=IF(A1>0,"pos","neg")&D5', 2)] }),
      };
      const t = await tray.create("sheet", "t");
      const last = await tray.create("sheet", "last");
      await tray.link(docs.x.cell("B1"), docs.s.cell("A1"), { id: "U", expect: { max: 10 } });
      await tray.link(docs.s.cell("B1"), t.cell("A1"), { id: "D", policy: { onError, onWarning } });
      await tray.link(t.cell("A1"), last.cell("A1"), { id: "E", policy: { onError, onWarning } });
      return { tray, docs, close, last };
    }
    async function run(docs: Record<"x" | "s", SheetHandle>, steps: Step[]) {
      for (const [doc, cell, input] of steps) await docs[doc].set(cell, input);
    }
    const ends: Record<string, Step[]> = {
      warning: [["x", "A1", "5"], ["x", "A2", ""], ["s", "D5", "0"]],
      error: [["x", "A1", "50"], ["x", "A2", "0"], ["s", "D5", "0"]],
      clean: [["x", "A1", "5"], ["x", "A2", "0"], ["s", "D5", "0"]],
    };
    const detours: Step[][] = [
      [["x", "A1", "50"], ["x", "A2", ""], ["s", "C9", "1"]], [["x", "A2", ""], ["x", "A2", "0"], ["x", "A1", "7"]],
    ];
    for (const [onError, onWarning] of policies) {
      const session = await build(onError, onWarning);
      const seen = new Map<string, string>();
      for (const detour of detours) for (const reverse of [false, true]) for (const [name, steps] of Object.entries(ends)) {
        await run(session.docs, detour);
        await run(session.docs, reverse ? [...steps].reverse() : steps);
        const status = await session.tray.status();
        expect(status.findings.map(item => item.code)).not.toContain("ExpectationUnchecked");
        const result = JSON.stringify(meaning(status), null, 1);
        expect(JSON.stringify(meaning(await session.tray.settle()), null, 1)).toBe(result);
        expect(result, `${onError}/${onWarning} ${name}`).toBe(seen.get(name) ?? result);
        seen.set(name, result);
      }
      session.close();
    }
  }, 120_000);

  it("delivers from and edits a sheet with a sparse 1,200-row lookup", async () => {
    const { tray } = await open();
    const edits = [
      set(1, "1"), set(1, "10", 2), set(2, "2"), set(2, "20", 2), set(1, "=VLOOKUP(2,A1:B1200,2,FALSE)", 4), set(1, "100", 6),
    ];
    const source = await tray.create("sheet", "src", { edits });
    const target = await tray.create("sheet", "dst");
    const status = await tray.link(source.cell("F1"), target.cell("A1"), { id: "total" });
    expect(status).toMatchObject({ publishable: true, coverage: { src: { kind: "complete" } } });
    expect(await target.read("A1")).toEqual(number(100));
    const guarded = await tray.create("sheet", "guarded", { edits, policy: { refuseOnError: true } });
    await guarded.set("F1", "101");
    expect(await guarded.read("D1")).toEqual(number(20));
    await guarded.set("D1", "");
  });

  it("accepts a guarded edit that completes a truncated audit and still refuses new errors", async () => {
    const { tray } = await open();
    const sheet = await tray.create("sheet", "wide", {
      edits: [
        ...Array.from({ length: 1010 }, (_, row) => set(row + 1, "'1")),
        ...Array.from({ length: 20 }, (_, row) => set(row + 1, "=IFERROR(F1,0)+0", 2)), set(1, "=1/0", 3),
      ],
      policy: { refuseOnError: true },
    });
    const coverage = async () => (await tray.status()).coverage.wide?.kind;
    expect(await coverage()).toBe("truncated");
    await expect(sheet.set("D1", "1")).rejects.toMatchObject({ code: "AuditIncomplete" });
    await expect(sheet.set("F1", "=1/0")).rejects.toMatchObject({ code: "EditRefused" });
    expect(await coverage()).toBe("truncated");
    await sheet.set("F1", "3");
    expect(await coverage()).toBe("complete");
    expect(await sheet.read("C1")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  });

  it("raises and clears findings of complete documents while another audit is incomplete", async () => {
    const adapter = createSheetAdapter(guests.sheet);
    let broken = false;
    const wrapped: EngineAdapter = { ...adapter, open(doc, store) {
      const opened = adapter.open(doc, store);
      const audit = opened.audit!;
      return { ...opened, audit: async at => broken && doc === "col"
        ? { version: 1, coverage: { kind: "truncated", bound: 1024, reason: "FindingCount" }, findings: [] } : audit(at) };
    } };
    const { tray } = await open({ adapters: [wrapped] });
    const col = await tray.create("sheet", "col", { edits: [set(1, "=1/0")] });
    const below = await tray.create("sheet", "below");
    const live = await tray.create("sheet", "live");
    const events: string[] = [];
    tray.handle({ types: ["findingRaised", "findingCleared"] }, event => {
      if ("finding" in event) events.push(`${event.type}:${event.finding.code}@${event.finding.origin.doc}`);
    });
    await tray.link(col.cell("A1"), below.cell("A1"));
    expect(events.splice(0).filter(item => item.includes("@col"))).toHaveLength(1);
    broken = true;
    await live.set("A1", "=1/0");
    expect(events.splice(0)).toEqual(["findingRaised:#DIV/0!@live"]);
    await live.set("A1", "1");
    expect(events.splice(0)).toEqual(["findingCleared:#DIV/0!@live"]);
    broken = false;
    await tray.settle();
    expect(events).toEqual([]);
  });

  it("keeps downstream values publishable after an upstream link is removed", async () => {
    const { tray } = await open();
    const x = await tray.create("sheet", "x", { edits: [set(1, "'12")] });
    const s = await tray.create("sheet", "s", { edits: [set(1, '=A1&"!"', 2)] });
    const t = await tray.create("sheet", "t");
    const memo = await tray.create("doc", "memo", { edits: memoEdits() });
    await tray.link(x.cell("A1"), s.cell("A1"), { id: "U" });
    await tray.link(s.cell("B1"), t.cell("A1"), { id: "D" });
    await tray.link(t.cell("A1"), memo.slot("revenue"), { id: "E" });
    expect(await tray.canPublish("t", "allowWarnings")).toBe(true);
    const heads = [await t.host.head(), await memo.host.head()];
    const cleared = new Set<unknown>();
    tray.handle({ types: ["findingCleared"], docs: ["t", "memo"] }, event => {
      if (event.type === "findingCleared") cleared.add(event.finding.origin.doc);
    });
    await tray.unlink("U");
    expect((await tray.status()).findings.map(item => item.code)).not.toContain("ExpectationUnchecked");
    expect(await tray.canPublish("memo", "allowWarnings")).toBe(true);
    expect(cleared).toEqual(new Set(["memo", "t"]));
    expect([await t.host.head(), await memo.host.head()]).toEqual(heads);
    expect(await t.read("A1")).toEqual({ kind: "text", value: "12!" });
  });

  it("carries one finding across 32 hops with default link IDs", async () => {
    const { tray } = await open();
    const sheets: SheetHandle[] = [await tray.create("sheet", "sheet-0", { edits: [set(1, "=B1+5")] })];
    for (let hop = 1; hop <= 32; hop++) sheets.push(await tray.create("sheet", `sheet-${hop}`));
    await tray.install({ links: sheets.slice(1).map((target, hop) => ({
      source: { doc: sheets[hop]!.doc, cell: "A1" }, target: { doc: target.doc, cell: "A1" },
    })) });
    const status = await tray.status();
    expect(status).toMatchObject({ settled: true, failed: [], health: "degraded" });
    const last = status.findings.find(item => item.origin.doc === "sheet-32" && item.via?.length === 32);
    expect(last).toMatchObject({ code: "FormulaReadsEmpty", parents: [expect.any(String)] });
    expect(await sheets[32]!.read("A1")).toEqual(number(5));
    expect((await sheets[0]!.set("B1", "0")).publishable).toBe(true);
    const beyond = await tray.create("sheet", "sheet-33");
    await tray.link(sheets[32]!.cell("A1"), beyond.cell("A1"), { id: "beyond" });
    const over = await sheets[0]!.set("B1", "");
    expect(over.failed).toMatchObject([{ linkId: "beyond", code: "ProvenanceLimit", class: "terminal" }]);
    expect(await sheets[0]!.set("B1", "0")).toMatchObject({ publishable: true, failed: [] });
  });

  it("dead-letters an over-budget policy evaluation at once", async () => {
    const { tray } = await open();
    const s = await tray.create("sheet", "s", { edits: [set(1, "5")] });
    const t = await tray.create("sheet", "t");
    vi.spyOn(tray.planner, "evaluatePolicy").mockImplementationOnce(() => { throw new LinkRefusal("LimitExceeded"); });
    const status = await tray.link(s.cell("A1"), t.cell("A1"), { id: "L" });
    expect(status.failed).toMatchObject([{ code: "LimitExceeded", class: "terminal", deadLetter: true, attempts: 1 }]);
  });

  it("delivers every event of 20 overlapping independent edits", async () => {
    const errors: unknown[] = [];
    const { tray } = await open({ onHandlerError: error => { errors.push(error); } });
    const s = await tray.create("sheet", "s");
    const raised: string[] = [];
    let settled = 0;
    tray.handle({ types: ["findingRaised"] }, event => { if ("finding" in event) raised.push(event.finding.code); });
    let release = () => {};
    tray.handle({ types: ["settled"] }, async () => {
      settled++;
      await new Promise<void>(resolve => { release = resolve; });
    });
    const edits: Promise<TrayStatus>[] = [];
    for (let index = 1; index <= 20; index++) {
      const finish = release;
      edits.push(s.set({ row: index, col: 1 }, index === 17 ? "=1/0" : String(index)));
      await vi.waitFor(async () => expect((await s.host.head()).tx).toBe(String(index)));
      await tray.status();
      finish();
      await vi.waitFor(() => expect(settled).toBe(index));
    }
    release();
    await Promise.all(edits);
    expect(raised).toEqual(["#DIV/0!"]);
    expect(errors).toEqual([]);
  });

  it("stops only the looping handler and still gives others every event", async () => {
    const errors: unknown[] = [];
    const { tray } = await open({ onHandlerError: error => { errors.push(error); } });
    const s = await tray.create("sheet", "s");
    const seen: string[] = [];
    let runs = 0;
    const edit = async (from: Tray) => {
      const sheet = from.open("s") as SheetHandle;
      await sheet.set("A1", ++runs % 2 ? "=1/0" : "1");
    };
    tray.handle({ types: ["settled"] }, async (_event, scoped) => {
      await new Promise(resolve => { setTimeout(resolve); });
      await edit(runs % 3 ? scoped : tray);
    });
    tray.handle({ types: ["findingRaised", "findingCleared"] }, event => { seen.push(event.type); });
    await s.set("B1", "1");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ code: "HandlerLoop" });
    expect(runs).toBe(16);
    expect(seen).toEqual(Array.from({ length: 16 }, (_, index) => index % 2 ? "findingCleared" : "findingRaised"));
  });

  it.each([
    ["0.1", { max: 0.1 }], ["0.1", { max: "0.1" }], ["0.1", { min: 0.1 }], ["0.3", { min: 0.3 }], ["0.3", { min: "0.3" }],
    ["1.1", { max: 1.1 }], ["1.1", { max: "1.1" }], ["-0.1", { min: -0.1 }], ["-0.1", { min: "-0.1" }],
    ["0.29", { min: 0.29, max: 0.29 }], ["0.29", { min: "0.29", max: "0.29" }],
  ])("includes the boundary itself: %s in %o", async (value, expectation) => {
    const { tray } = await open();
    const s = await tray.create("sheet", "s", { edits: [set(1, value)] });
    const t = await tray.create("sheet", "t");
    const status = await tray.link(s.cell("A1"), t.cell("A1"), { id: "L", expect: expectation, policy: { onError: "block" } });
    expect(status).toMatchObject({ publishable: true, failed: [] });
    expect(await t.read("A1")).toEqual(number(Number(value)));
    const outside = "max" in expectation ? Number(value) + 1e-9 : Number(value) - 1e-9;
    expect((await s.set("A1", String(outside))).failed).toMatchObject([{ code: "PolicyBlocked" }]);
  });
});
