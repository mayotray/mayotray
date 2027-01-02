import { createSqliteStore } from "@mayotray/host/sqlite";
import { loadSheetWasm } from "@mayotray/sheet/node";
import type { SlideInput } from "@mayotray/slides";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryCoordinator, openTray, type LinkDecl, type SheetHandle, type Tray } from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { bitsFromFloat } from "../src/values.js";
import { wasm } from "./harness.js";

const guests = { ...wasm(), sheet: loadSheetWasm("tier3_full") };
const set = (input: string, col = 1) => ({ op: "set" as const, sheetId: 1, row: 1, col, input });
const KiB = 1024;
const MiB = 1024 * KiB;

/** Counts the text that coordinator statements bind and return. */
function meter(store: ReturnType<typeof createSqliteStore>) {
  const bytes = { read: 0, written: 0 };
  const size = (values: Iterable<unknown>) => {
    let total = 0;
    for (const value of values) if (typeof value === "string") total += Buffer.byteLength(value);
    return total;
  };
  const { database } = store;
  const prepare = database.prepare.bind(database);
  vi.spyOn(database, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (!sql.includes("mayotray_tray_")) return statement;
    return new Proxy(statement, {
      get(target, key) {
        const call: unknown = Reflect.get(target, key);
        if (typeof call !== "function") return call;
        return (...values: unknown[]) => {
          const result: unknown = call.apply(target, values);
          if (key === "run") bytes.written += size(values);
          if (key === "get") bytes.read += size(Object.values(result ?? {}));
          if (key === "all") for (const row of result as object[]) bytes.read += size(Object.values(row));
          return result;
        };
      },
    });
  });
  return bytes;
}

/** Counts every byte the process encodes as canonical JSON, including what engines exchange with their guests. */
function encoded() {
  const count = { bytes: 0 };
  const decode = TextDecoder.prototype.decode;
  vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (this: TextDecoder, input, options) {
    count.bytes += input?.byteLength ?? 0;
    return decode.call(this, input, options);
  });
  return count;
}

describe.each(["memory", "sqlite"])("%s coordinator amplification", backend => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanup.length) cleanup.pop()!();
  });

  async function open() {
    const store = backend === "sqlite" ? createSqliteStore({ path: ":memory:" }) : undefined;
    const sql = store ? meter(store) : { read: 0, written: 0 };
    const coordinator = store ? createSqliteCoordinator(store) : createMemoryCoordinator();
    const tray = await openTray({ wasm: guests, coordinator, ...(store && { storage: store }) });
    cleanup.push(() => {
      tray.close();
      store?.close();
    });
    return { tray, coordinator, sql };
  }

  /** Every sheet adds one warning of its own, so the last one reports a warning for each hop above it. */
  async function chain(tray: Tray, hops: number) {
    const sheets: SheetHandle[] = [];
    for (let i = 0; i <= hops; i++) sheets.push(await tray.create("sheet", `sheet-${i}`, { edits: [set("=B1+C1")] }));
    await sheets[0]!.set("B1", "1");
    await tray.install({ links: sheets.slice(1).map((sheet, i) => ({
      id: `hop-${i}`, source: { doc: sheets[i]!.doc, cell: "A1" }, target: { doc: sheet.doc, cell: "B1" },
    })) });
    return sheets;
  }

  async function measureChain(hops: number) {
    const { tray, coordinator, sql } = await open();
    const sheets = await chain(tray, hops);
    const text = encoded();
    Object.assign(sql, { read: 0, written: 0 });
    const status = await sheets[0]!.set("B1", "7");
    const result = { ...sql, encoded: text.bytes };
    vi.restoreAllMocks();
    expect(status).toMatchObject({ settled: true, health: "degraded", failed: [], pending: [] });
    expect(status.findings).toHaveLength((hops + 1) * (hops + 2) / 2);
    expect(Math.max(...status.findings.map(item => item.via?.length ?? 0))).toBe(hops);
    expect(await sheets[hops]!.read("A1")).toEqual({ kind: "floatBits", value: bitsFromFloat(7) });
    return { ...result, findings: Buffer.byteLength(JSON.stringify(status.findings)), decisions: coordinator.read().overlay.decisions };
  }

  it("keeps a 32-hop chain of repeated warnings proportional to its distinct evidence", async () => {
    const half = await measureChain(16);
    const full = await measureChain(32);
    expect(full.findings).toBeGreaterThan(4 * MiB);
    expect(full.encoded).toBeLessThan(16 * MiB);
    expect(full.encoded / half.encoded).toBeLessThan(5);
    expect(full.read).toBeLessThan(64 * KiB);
    expect(full.written).toBeLessThan(2 * MiB);
    if (backend === "sqlite") expect(full.written / half.written).toBeLessThan(4.5);
    const { findings, lastGood } = full.decisions["hop-31"]!;
    expect(lastGood!.findings).toBe(findings);
    const hops = new Set(findings.flatMap(item => item.via ?? []));
    expect(hops.size).toBe(32);
  }, 60_000);

  it("plans a 100-link fan-out once and writes only the rows each delivery changes", async () => {
    const { tray, coordinator, sql } = await open();
    const source = await tray.create("sheet", "source", { edits: [set("1")] });
    const links: LinkDecl[] = [];
    const slots = Array.from({ length: 10 }, (_, i) => `slot-${i}`);
    const slides: SlideInput[] = [{ id: "cover", elements: slots.map((slotKey, i) => ({
      id: slotKey, bounds: { x: 914400, y: 100000 + 400000 * i, width: 4572000, height: 300000 }, content: { kind: "link_slot", slotKey },
    })) }];
    const nodes = [{ kind: "section", id: "all", title: "All", blocks: slots.map(slotKey => ({
      kind: "paragraph", id: slotKey,
      rows: [[{ kind: "slot", slot: { slotKey, expected: "text", fallback: { kind: "text", value: "pending" } } }]],
    })) }];
    for (let i = 0; i < 10; i++) {
      const doc = `target-${i}`;
      if (i < 6) await tray.create("sheet", doc);
      else if (i < 8) {
        await tray.create("doc", doc, { edits: [{ op: "setTemplate", root: { kind: "document", title: "All" }, nodes }] });
      } else await tray.create("slides", doc, { edits: [{ op: "setDeck", deck: { title: "All" }, slides }] });
      slots.forEach((slot, j) => links.push({
        id: `link-${i}-${j}`, source: { doc: "source", cell: "A1" },
        target: i < 6 ? { doc, cell: { row: 1, col: j + 1 } } : { doc, slot },
      }));
    }
    await tray.install({ links });
    const before = coordinator.read();
    const plan = vi.spyOn(tray.planner, "plan");
    const validate = vi.spyOn(tray.planner, "validate");
    const evaluate = vi.spyOn(tray.planner, "evaluatePolicy");
    const heads = tray.documents().map(({ doc }) => vi.spyOn(tray.host(doc), "head"));
    const text = encoded();
    Object.assign(sql, { read: 0, written: 0 });
    const status = await source.set("A1", "42");
    const result = { ...sql, encoded: text.bytes };
    expect(status).toMatchObject({ settled: true, publishable: true, health: "ok", findings: [] });
    expect(plan).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls.length).toBeLessThanOrEqual(3);
    expect(evaluate).toHaveBeenCalledTimes(100);
    expect(heads.reduce((total, head) => total + head.mock.calls.length, 0)).toBeLessThan(200);
    expect(result.encoded).toBeLessThan(24 * MiB);
    expect(result.read).toBeLessThan(64 * KiB);
    expect(result.written).toBeLessThan(MiB);
    vi.restoreAllMocks();
    const after = coordinator.read();
    expect(after.version).toBe(before.version + 200);
    expect(after.registry.links).toBe(before.registry.links);
    for (const link of links) {
      const handle = tray.open(link.target.doc);
      const value = handle.kind === "sheet" ? await handle.read(link.target.cell!) : await handle.read(link.target.slot!);
      expect(value).toEqual(handle.kind === "doc" ? { kind: "text", value: "42" } : { kind: "floatBits", value: bitsFromFloat(42) });
    }
  }, 60_000);

  it("shares unchanged rows between snapshots and isolates them from callers", async () => {
    const { tray, coordinator } = await open();
    const source = await tray.create("sheet", "source", { edits: [set("1"), set("1", 2)] });
    const target = await tray.create("sheet", "target");
    await tray.link(source.cell("A1"), target.cell("A1"), { id: "first" });
    await tray.link(source.cell("B1"), target.cell("B1"), { id: "second" });
    const before = coordinator.read();
    const edited = structuredClone(before);
    delete edited.overlay.decisions.first;
    coordinator.saveRegistry(edited.registry, edited.version, { overlay: edited.overlay });
    const after = coordinator.read();
    expect(Object.keys(after.overlay.decisions)).toEqual(["second"]);
    expect(after.overlay.decisions.second).toBe(before.overlay.decisions.second);
    expect(after.registry).toBe(before.registry);
    expect(before.overlay.decisions).toHaveProperty("first");
    edited.overlay.decisions.second!.findings.push(null as never);
    edited.registry.links.length = 0;
    after.incarnations.clear();
    tray.registry().links.length = 0;
    expect(coordinator.read()).toMatchObject({ registry: { links: [{ id: "first" }, { id: "second" }] },
      overlay: { decisions: { second: { findings: [] } } } });
    expect(coordinator.read().incarnations.size).toBe(2);
    expect(() => { after.overlay.decisions.second!.good = false; }).toThrow(TypeError);
  });
});
