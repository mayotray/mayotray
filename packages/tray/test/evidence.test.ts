import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { describe, expect, it, vi } from "vitest";
import { createMemoryCoordinator, openTray, type CoordinatorSnapshot, type TrayOverlay } from "../src/index.js";
import { own, pack, same, unpack, wireBytes } from "../src/evidence.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { wasm } from "./harness.js";

const guests = wasm();
const bytes = (value: unknown) => new TextEncoder().encode(canonical(value)).length;

describe("owned evidence", () => {
  it.each([
    [[]], [{}], ["\u0000\"\\é😀\u007f"], [[1, -5, null, true, false, "", { b: [[]], a: { "k\"": "ß" } }]], [Number.MAX_SAFE_INTEGER],
  ])("counts the canonical bytes of %j", value => {
    expect(wireBytes(value)).toBe(bytes(value));
    expect(own(value)).toEqual(value);
  });

  it("counts shared parts every time they appear and keeps them shared", () => {
    const hop = { linkId: "a", pins: ["x".repeat(300)] };
    const value = own({ first: [hop, hop], second: { hop } });
    expect(wireBytes(value)).toBe(bytes(value));
    expect(value.first[0]).toBe(value.first[1]);
    expect(value.second.hop).toBe(value.first[0]);
    hop.pins.push("later");
    expect(value.first[0]!.pins).toHaveLength(1);
    expect(own(value)).toBe(value);
    expect(wireBytes({ value, more: [value.second] })).toBe(bytes({ value, more: [value.second] }));
  });

  it("refuses what canonical JSON refuses", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const value of [undefined, 0.5, -0, NaN, "\ud800", 1n, { a: undefined }, [, 1], { "é": 1 }, new Date(0), new Map(), cyclic]) {
      expect(() => canonical(value)).toThrow(TypeError);
      expect(() => wireBytes(value)).toThrow(TypeError);
    }
  });

  it("stores each finding and hop once and restores the same value", () => {
    const hops = Array.from({ length: 4 }, (_, i) => ({ linkId: `hop-${i}`, pad: "x".repeat(500) }));
    const findings = own(hops.map((_, i) => ({ code: `c${i}`, via: hops.slice(i) })));
    const value = own({ action: "pass", findings, lastGood: { findings }, policyResult: { findings: [findings[0], { code: "local" }] } });
    const stored = canonical(pack(value));
    expect(stored.length).toBeLessThan(3000);
    expect(bytes(value)).toBeGreaterThan(12_000);
    const restored = unpack(parseCanonical(stored)) as typeof value;
    expect(restored).toEqual(value);
    expect(restored.lastGood.findings[3]).toBe(restored.findings[3]);
    expect(restored.findings[0]!.via![3]).toBe(restored.findings[3]!.via![0]);
  });

  it.each([-1, 1, 0.5, "0", "length", null])("refuses a stored row whose finding position is %j", position => {
    expect(() => unpack({ findings: [{}], hops: [], value: { findings: [position] } })).toThrow("CorruptCoordinator");
    expect(() => unpack({ findings: [{ via: [position] }], hops: [{}], value: {} })).toThrow("CorruptCoordinator");
  });

  it("compares structure, not key order or identity", () => {
    expect(same({ a: [1, { b: null }], c: "x" }, { c: "x", a: [1, { b: null }] })).toBe(true);
    for (const [a, b] of [[[], {}], [{ a: 1 }, { b: 1 }], [[1], [1, 2]], [null, {}], [{ a: 1 }, { a: 1, b: 1 }]]) {
      expect(same(a, b)).toBe(false);
    }
  });
});

describe("coordinator evidence budget", () => {
  const empty = createMemoryCoordinator().read();
  const overlay = (patch: Partial<TrayOverlay>) => ({ ...structuredClone(empty.overlay), ...patch });
  const limit = 24 * 1024 * 1024;

  it.each(["memory", "sqlite"])("accepts exactly the documented bytes in %s", backend => {
    using storage = backend === "sqlite" ? createSqliteStore({ path: ":memory:" }) : null;
    const coordinator = storage ? createSqliteCoordinator(storage) : createMemoryCoordinator();
    const save = (next: TrayOverlay) => coordinator.saveRegistry(empty.registry, coordinator.version(), { overlay: next });
    const padded = (size: number) => overlay({ documents: { pad: { note: "x".repeat(size) } as never } });
    const base = bytes(padded(0));
    save(padded(limit - base));
    expect(() => save(padded(limit - base + 1))).toThrow("LimitExceeded");
    const baseline = (size: number) => overlay({ findings: ["x".repeat(size - 4)] as never });
    save(baseline(8 * 1024 * 1024));
    expect(() => save(baseline(8 * 1024 * 1024 + 1))).toThrow("LimitExceeded");
    const command = (size: number) => ({
      requestId: "r", action: "deliver" as const, linkId: "l", sourceDoc: "s", targetDoc: "t", command: "x".repeat(size),
      sourceRev: { tx: "1", digest: "a".repeat(64), engine: "e" }, targetBase: { tx: "0", digest: "b".repeat(64), engine: "e" },
    });
    save(overlay({}));
    const room = (limit - bytes(overlay({}))) / 2 - 4096 - bytes(command(0));
    expect(() => coordinator.stage(command(Math.floor(room) + 1))).toThrow("LimitExceeded");
    coordinator.stage(command(Math.floor(room)));
    expect(coordinator.pending()).toHaveLength(1);
  });
});

describe("SQLite coordinator files", () => {
  const set = (input: string, col = 1) => ({ op: "set", sheetId: 1, row: 1, col, input });

  async function populate(path: string) {
    const storage = createSqliteStore({ path });
    const coordinator = createSqliteCoordinator(storage);
    const tray = await openTray({ wasm: guests, storage, coordinator });
    const sheets = [];
    for (const doc of ["a", "b", "c"]) sheets.push(await tray.create("sheet", doc, { edits: [set("=B1+C1")] }));
    const [a, b, c] = sheets;
    await a!.set("B1", "1");
    await tray.link(a!.cell("A1"), b!.cell("B1"), { id: "first" });
    vi.spyOn(c!.host, "apply").mockRejectedValueOnce({ code: "ResourceExhausted" });
    await tray.link(b!.cell("A1"), c!.cell("B1"), { id: "second" });
    expect(coordinator.pending()).toHaveLength(1);
    return { storage, coordinator };
  }

  function withFile<T>(run: (path: string) => Promise<T>) {
    const directory = mkdtempSync(join(tmpdir(), "tray-files-"));
    return run(join(directory, "tray.sqlite")).finally(() => rmSync(directory, { recursive: true, force: true }));
  }

  /** Writes the snapshot as 0.3.0 did: one registry row, with every decision and finding written out in full. */
  function inline(storage: ReturnType<typeof createSqliteStore>, state: CoordinatorSnapshot) {
    for (const table of ["cursors", "decisions", "findings"]) storage.database.exec(`DROP TABLE mayotray_tray_${table}`);
    storage.database.prepare("UPDATE mayotray_tray_registry SET state = ?, overlay = ?")
      .run(canonical(state.registry), canonical(state.overlay));
    for (const item of state.pending) {
      storage.database.prepare("UPDATE mayotray_tray_outbox SET envelope = ? WHERE request_id = ?").run(canonical(item), item.requestId);
    }
  }

  it("moves an earlier file into rows once and keeps its deliveries", () => withFile(async path => {
    const { storage, coordinator } = await populate(path);
    const before = coordinator.read();
    inline(storage, before);
    storage.close();
    using reopened = createSqliteStore({ path });
    const migrated = createSqliteCoordinator(reopened);
    expect(migrated.read()).toEqual({ ...before, version: before.version + 1 });
    expect(createSqliteCoordinator(reopened).version()).toBe(before.version + 1);
    using tray = await openTray({ wasm: guests, storage: reopened, coordinator: migrated });
    expect(await tray.settle()).toMatchObject({ settled: true, failed: [], pending: [] });
    expect(migrated.read().registry.cursors.map(row => row.linkId)).toEqual(["first", "second"]);
    expect(await tray.host("c").head()).toMatchObject({ tx: "2" });
  }));

  it("refuses inline rows that an older process wrote after the move", () => withFile(async path => {
    const { storage, coordinator } = await populate(path);
    const state = coordinator.read();
    using peer = createSqliteStore({ path });
    peer.database.prepare("UPDATE mayotray_tray_registry SET state = ?, overlay = ?, version = version + 1")
      .run(canonical(state.registry), canonical(state.overlay));
    expect(() => coordinator.read()).toThrow("UnsupportedCoordinatorSchema");
    storage.close();
  }));

  it("returns the same snapshot after a write as a fresh connection does", () => withFile(async path => {
    const { storage, coordinator } = await populate(path);
    const state = coordinator.read();
    for (const [requestId, tx] of [["z", "9"], ["y", "10"], ["x", "9"]] as const) {
      coordinator.stage({ ...state.pending[0]!, requestId, sourceRev: { ...state.pending[0]!.sourceRev, tx } });
    }
    for (const doc of ["z\u{1f600}", "z\uffff", "b2"]) {
      coordinator.saveRegistry(state.registry, coordinator.version(), { ready: { doc, kind: "sheet" } });
    }
    using peer = createSqliteStore({ path });
    const other = createSqliteCoordinator(peer);
    expect(coordinator.read()).toEqual(other.read());
    expect(coordinator.pending().map(item => item.requestId).slice(-3)).toEqual(["x", "z", "y"]);
    other.dropPending("second");
    expect(coordinator.read()).toEqual(other.read());
    expect(() => coordinator.saveRegistry(state.registry, state.version, {})).toThrow("CoordinatorConflict");
    storage.close();
  }));

  it("reloads when another connection changes the file without advancing the version", () => withFile(async path => {
    const { storage, coordinator } = await populate(path);
    expect(coordinator.failures()).toHaveLength(1);
    using peer = createSqliteStore({ path });
    peer.database.exec("DELETE FROM mayotray_tray_failures");
    expect(coordinator.failures()).toEqual([]);
    storage.close();
  }));
});

it("keeps committed state when a memory write is refused", async () => {
  const coordinator = createMemoryCoordinator();
  const tray = await openTray({ wasm: guests, storage: new MemoryStorage(), coordinator });
  await tray.create("sheet", "a");
  const before = coordinator.read();
  expect(() => coordinator.saveRegistry(before.registry, before.version, { overlay: { ...before.overlay, findings: [0.5] as never } }))
    .toThrow(TypeError);
  expect(coordinator.read()).toEqual(before);
});
