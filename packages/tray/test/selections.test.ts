import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, MemoryStorage, type OperationAuthorization } from "@mayotray/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMemoryCoordinator, openTray, sheetCell, type SelectionRule, type Tray, type TrayOptions,
} from "../src/index.js";
import { openSqliteTray } from "../src/sqlite.js";
import { wasm } from "./harness.js";

const guests = wasm();
const edit = (col: number, input: string) => ({ op: "set", sheetId: 1, row: 1, col, input });
const rule = (name: string, source = "present"): SelectionRule => ({
  doc: "source", name, inputs: [sheetCell("B1"), sheetCell("A1")],
  block: { runtime: "tray.scalar/1", source },
});
const unavailable = (name: string): SelectionRule => ({
  ...rule(name), block: { runtime: "not-installed", source: "test rule" },
});
const key = (name: string) => ({ doc: "source", name });
const nameOf = (input: OperationAuthorization) => input.resources.find(item => item.namespace === "mayotray.selection")?.key;

describe.each(["memory", "sqlite"])("%s Tray selections", backend => {
  const clients = new Set<Tray>();
  let dir: string | undefined;
  let storage: MemoryStorage;
  let coordinator: ReturnType<typeof createMemoryCoordinator>;
  beforeEach(() => {
    dir = backend === "sqlite" ? mkdtempSync(join(tmpdir(), "tray-selections-")) : undefined;
    storage = new MemoryStorage();
    coordinator = createMemoryCoordinator();
  });
  afterEach(() => {
    for (const tray of clients) tray.close();
    clients.clear();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  async function open(options: Omit<Partial<TrayOptions>, "storage" | "coordinator" | "selectionLog"> = {}) {
    const tray = dir ? await openSqliteTray({ wasm: guests, path: join(dir, "tray.sqlite"), ...options })
      : await openTray({ wasm: guests, storage, coordinator, ...options });
    clients.add(tray);
    return tray;
  }
  function close(tray: Tray) {
    clients.delete(tray);
    tray.close();
  }
  const setup = (tray: Tray) => tray.create("sheet", "source", { edits: [edit(1, "10"), edit(2, "=2*A1")] });

  it("filters explicit refs in order, refreshes after delivery, and reopens prior membership without the resolver", async () => {
    const tray = await open();
    const source = await setup(tray);
    const target = await tray.create("sheet", "target");
    await tray.link(source.cell("B1"), target.cell("A1"));
    const initial = await tray.selections.define(rule("Overtime", "number >= 20"), null);
    expect(initial.result?.refs).toEqual([sheetCell("B1")]);
    expect(initial.inputPin).toEqual(await source.host.pin());

    const next = await source.set("A1", "21");
    expect(next).toMatchObject({ settled: true, publishable: true, staleSelections: [] });
    expect(Object.isFrozen(next.staleSelections)).toBe(true);
    expect(await target.read("A1")).toEqual(await source.read("B1"));
    expect((await tray.selections.read(key("Overtime"))).result?.refs).toEqual(rule("Overtime").inputs);
    const prior = await source.host.head();
    await source.host.apply({ requestId: "raw", baseTx: prior.tx, edits: [edit(1, "2")] });
    const api = tray.selections;
    close(tray);
    await expect(api.read(key("Overtime"), "0")).rejects.toMatchObject({ code: "Closed" });
    await expect(api.define(rule("Closed"), null)).rejects.toMatchObject({ code: "Closed" });
    await expect(api.refresh(key("Overtime"))).rejects.toMatchObject({ code: "Closed" });

    const reopened = await open();
    expect(await reopened.selections.read(key("Overtime"), "0")).toEqual(initial);
    expect(await reopened.status()).toMatchObject({ settled: false, staleSelections: [key("Overtime")] });
    expect(await reopened.settle()).toMatchObject({ settled: true, staleSelections: [] });
    expect((await reopened.selections.read(key("Overtime"))).result?.refs).toEqual([]);
  });

  it("never reports settlement across the two-handle [B] → [A,B] → [A] race", async () => {
    const writer = await open();
    await setup(writer);
    await writer.selections.define(rule("A"), null);
    await writer.selections.define(unavailable("B"), null);
    const start = await writer.status();
    expect(start.staleSelections).toEqual([key("B")]);

    const transitions: unknown[] = [];
    let raced = false;
    const reader = await open({
      async authorizeOperation(input) {
        if (input.action !== "read" || nameOf(input) !== canonical("B") || raced) return true;
        raced = true;
        await writer.selections.define(unavailable("A"), "0");
        transitions.push((await writer.status()).staleSelections);
        await writer.selections.define(rule("B"), "0");
        transitions.push((await writer.status()).staleSelections);
        return true;
      },
    });
    const sampled = await reader.status();
    expect(raced).toBe(true);
    expect(transitions).toEqual([[key("A"), key("B")], [key("A")]]);
    expect(sampled.settled).toBe(false);
    expect(sampled.version).toBe(start.version);
    expect(await reader.status()).toMatchObject({ settled: false, staleSelections: [key("A")] });
  });

  it("fails closed if a raw source write invalidates the exact Findings pins during selection inspection", async () => {
    const writer = await open();
    const source = await setup(writer);
    await writer.selections.define(rule("Pinned"), null);
    const before = await source.host.pin();
    let moved = false;
    const reader = await open({
      async authorizeOperation(input) {
        if (!moved && input.action === "read" && nameOf(input) === canonical("Pinned")) {
          moved = true;
          await source.host.apply({ requestId: "race", baseTx: before.tx, edits: [edit(1, "11")] });
        }
        return true;
      },
    });
    expect(await reader.status()).toMatchObject({
      settled: false, pins: [before], selectionCoverage: { kind: "incomplete" },
    });
    expect(moved).toBe(true);
    expect(await reader.status()).toMatchObject({ settled: false, staleSelections: [key("Pinned")] });
  });

  it("redacts withheld names without blocking unrelated document publication", async () => {
    const writer = await open();
    await setup(writer);
    await writer.create("sheet", "public");
    const secret = "withheld-payroll";
    for (const name of ["z-visible", secret, "a-visible"]) {
      await writer.selections.define(unavailable(name), null);
    }
    const reader = await open({
      authorize: () => true,
      authorizeOperation: input => nameOf(input) !== canonical(secret),
    });
    await expect(reader.selections.read(key(secret))).rejects.toMatchObject({ code: "Forbidden" });
    await expect(reader.selections.refresh(key(secret))).rejects.toMatchObject({ code: "Forbidden" });
    const status = await reader.settle();
    expect(status).toMatchObject({
      settled: false, publishable: true, selectionCoverage: { kind: "incomplete" },
      withheldSelections: 1, staleSelections: [key("a-visible"), key("z-visible")],
    });
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(await reader.canPublish("public")).toBe(true);
  });

  it("keeps committed selections and automatic refreshes successful when observers throw", async () => {
    const errors: string[] = [];
    const operations: OperationAuthorization[] = [];
    const tray = await open({
      authorizeOperation: input => { operations.push(input); return true; },
      onHandlerError: error => { errors.push((error as Error).message); },
    });
    const source = await setup(tray);
    const listener = tray.subscribe(event => {
      if (event.type === "selection") throw new Error("observer failed");
    });
    const asyncListener = tray.subscribe(async event => {
      if (event.type === "selection") throw new Error("async observer failed");
    });
    await Promise.all([listener.ready, asyncListener.ready]);
    expect((await tray.selections.define(rule("Observed", "number >= 20"), null)).revision.tx).toBe("0");
    expect(await source.set("A1", "21")).toMatchObject({ settled: true, staleSelections: [] });
    expect((await tray.selections.read(key("Observed"))).revision.tx).toBe("1");
    await expect.poll(() => errors.toSorted()).toEqual([
      "async observer failed", "async observer failed", "observer failed", "observer failed",
    ]);
    expect(operations).toEqual(expect.arrayContaining([expect.objectContaining({
      engine: "mayotray.selection/1", origin: "tray", onBehalfOf: "local", action: "apply", phase: "commit",
    })]));
  });

  it("preserves selection CAS under two independent Tray write queues", async () => {
    const first = await open();
    await setup(first);
    const second = await open();
    const results = await Promise.allSettled([
      first.selections.define(rule("CAS"), null), second.selections.define(rule("CAS", "text == none"), null),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({
      status: "rejected", reason: expect.objectContaining({ code: "SelectionConflict" }),
    }));
    expect((await second.selections.read(key("CAS"))).revision.tx).toBe("0");
  });
});
