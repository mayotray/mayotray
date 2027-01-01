import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { canonical, encodeSortableKey, parseCanonical, type OperationAuthorization } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { isSheetHandle, isSlotHandle, openTray } from "../src/index.js";
import { createSqliteCoordinator, openSqliteTray } from "../src/sqlite.js";
import type { TrayCoordinator } from "../src/index.js";
import { authorize, deckEdits, memoEdits, wasm } from "./harness.js";

it.each(["memory", "sqlite"])("preserves prototype authorization and isolates a denied %s slot commit", async backend => {
  class Options {
    path = ":memory:";
    wasm = wasm();
    actor = "analyst";
    authorize = authorize;
    checks: OperationAuthorization[] = [];
    authorizeOperation(input: OperationAuthorization) {
      this.checks.push(input);
      return !(input.doc === "memo" && input.phase === "commit" && input.resources.some(row =>
        row.namespace === "slot" && row.key === encodeSortableKey([{ kind: "str", value: "revenue" }])));
    }
  }
  const options = new Options();
  using tray = await (backend === "memory" ? openTray(options) : openSqliteTray(options));
  const source = await tray.create("sheet", "model");
  const memo = await tray.create("doc", "memo", { edits: memoEdits() });
  const deck = await tray.create("slides", "deck", { edits: deckEdits("Q1") });
  await source.set("A1", "live");
  const status = await tray.install({ links: [
    { id: "blocked", source: { doc: "model", cell: "A1" }, target: { doc: "memo", slot: "revenue" } },
    { id: "sibling", source: { doc: "model", cell: "A1" }, target: { doc: "memo", slot: "status" } },
    { id: "slides", source: { doc: "model", cell: "A1" }, target: { doc: "deck", slot: "revenue" } },
  ] });
  expect(status.failed).toMatchObject([{ code: "Forbidden", class: "authorization", linkId: "blocked", deadLetter: true }]);
  expect(await memo.read("revenue")).toEqual({ kind: "blank" });
  expect(await memo.read("status")).toEqual({ kind: "text", value: "live" });
  expect(await deck.read("revenue")).toEqual({ kind: "text", value: "live" });
  expect(options.checks.every(input => input.origin === "tray")).toBe(true);
  for (const linkId of ["blocked", "sibling", "slides"]) {
    const writes = options.checks.filter(input => input.relatedDocs?.[0]?.linkId === linkId);
    expect(writes.map(input => input.phase)).toEqual(["request", "commit"]);
    for (const input of writes) expect(input).toMatchObject({
      action: "apply", onBehalfOf: "analyst", editOps: ["bind"], relatedDocs: [{ doc: "model", linkId }],
    });
    expect(writes[1]?.scope).toEqual({ kind: "listed", complete: true });
  }
  expect(options.checks.find(input => input.doc === "model" && input.action === "apply")).not.toHaveProperty("relatedDocs");
});

function crashingCoordinator(inner: TrayCoordinator, crash: () => boolean): TrayCoordinator {
  return {
    ...inner,
    saveRegistry(state, version, change) {
      if (crash() && state.cursors.length > 0) throw new Error("simulated crash");
      inner.saveRegistry(state, version, change);
    },
  };
}

it("reopens SQLite and keeps settled links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-tray-"));
  const path = join(dir, "forecast.sqlite");
  const guests = wasm();
  {
    using tray = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
    const model = await tray.create("sheet", "model");
    const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
    await model.set("B2", "42");
    await tray.link(model.cell("B2"), deck.slot("revenue"));
    expect((await tray.status()).settled).toBe(true);
    expect(await deck.read("revenue")).toEqual(await model.read("B2"));
  }
  using cold = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
  const model = cold.open("model");
  const deck = cold.open("q1");
  expect(isSheetHandle(model)).toBe(true);
  expect(isSlotHandle(deck)).toBe(true);
  if (!isSheetHandle(model) || !isSlotHandle(deck)) throw new Error("reopened handles");
  expect((await cold.status()).settled).toBe(true);
  expect(await deck.read("revenue")).toEqual(await model.read("B2"));
  await model.set("B2", "99");
  expect(await deck.read("revenue")).toEqual(await model.read("B2"));
}, 30_000);

it("replays a frozen command after a crash between commit and registry ack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-tray-crash-"));
  const path = join(dir, "forecast.sqlite");
  const guests = wasm();
  const storage = createSqliteStore({ path });
  let crash = false;
  const tray = await openTray({
    wasm: guests, actor: "analyst", authorize, storage,
    coordinator: crashingCoordinator(createSqliteCoordinator(storage), () => crash),
  });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("B2", "7");
  crash = true;
  await expect(tray.link(model.cell("B2"), deck.slot("revenue"))).rejects.toThrow("simulated crash");
  crash = false;
  storage.close();

  using restored = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
  const live = restored.open("q1");
  const source = restored.open("model");
  if (!isSlotHandle(live) || !isSheetHandle(source)) throw new Error("restored handles");
  const status = await restored.settle();
  expect(status.settled).toBe(true);
  expect((await live.host.head()).tx).toBe("2");
  expect(await live.read("revenue")).toEqual(await source.read("B2"));
  expect((await restored.settle()).pending).toEqual([]);
}, 30_000);

it("rolls back links when a coordinator overlay write fails", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tray-policy-")), "tray.sqlite");
  const guests = wasm();
  const storage = createSqliteStore({ path });
  try {
    const coordinator = createSqliteCoordinator(storage);
    const tray = await openTray({ storage, coordinator, wasm: guests });
    const source = await tray.create("sheet", "source", { policy: { refuseOnError: true } });
    await tray.create("sheet", "target", { policy: { onError: "block" } });
    await source.set("A1", "10");
    storage.database.exec(`
      CREATE TEMP TRIGGER interrupt_overlay BEFORE UPDATE OF overlay ON mayotray_tray_registry
      WHEN NEW.overlay IS NOT OLD.overlay
      BEGIN SELECT RAISE(ABORT, 'interrupted policy write'); END;
    `);
    await expect(tray.install({ links: [
      { source: { doc: "source", cell: "A1" }, target: { doc: "target", cell: "A1" }, expect: { max: 5 } },
      { source: { doc: "source", cell: "A1" }, target: { doc: "target", cell: "A2" } },
    ] })).rejects.toThrow("interrupted policy write");
    expect(tray.registry().links).toEqual([]);
  } finally {
    storage.close();
  }
  using cold = await openSqliteTray({ path, wasm: guests });
  const source = cold.open("source");
  const target = cold.open("target");
  if (!isSheetHandle(source) || !isSheetHandle(target)) throw new Error("Expected sheets");
  expect((await cold.settle()).publishable).toBe(true);
  expect(await target.read("A1")).toEqual({ kind: "blank" });
  await expect(source.set("A1", "=1/0")).rejects.toMatchObject({ code: "EditRefused" });
  const blocked = await cold.link(source.cell("A1"), target.cell("A1"), { expect: { max: 5 } });
  expect(blocked.failed[0]?.code).toBe("PolicyBlocked");
  expect(await target.read("A1")).toEqual({ kind: "blank" });
}, 30_000);

it("loads an overlay that predates expectationFindings", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tray-overlay-")), "tray.sqlite");
  const guests = wasm();
  {
    using tray = await openSqliteTray({ path, wasm: guests });
    const source = await tray.create("sheet", "source");
    const target = await tray.create("sheet", "target");
    await source.set("A1", "12");
    await tray.link(source.cell("A1"), target.cell("A1"), { expect: { max: 10 } });
  }
  const storage = createSqliteStore({ path });
  try {
    const row = storage.database.prepare("SELECT overlay FROM mayotray_tray_registry WHERE id = 1").get();
    if (typeof row?.overlay !== "string") throw new Error("missing overlay");
    const parsed = parseCanonical(row.overlay) as Record<string, unknown>;
    expect(parsed.schema).toBe(2);
    expect(parsed.decisions).toBeDefined();
    delete parsed.expectationFindings;
    parsed.findings = [];
    storage.database.prepare("UPDATE mayotray_tray_registry SET overlay = ? WHERE id = 1").run(canonical(parsed));
  } finally {
    storage.close();
  }
  using cold = await openSqliteTray({ path, wasm: guests });
  const status = await cold.status();
  expect(status.settled).toBe(true);
  expect(status.publishable).toBe(false);
  expect(status.findings.map(item => item.code)).toContain("OutOfRange");
  const source = cold.open("source");
  if (!isSheetHandle(source)) throw new Error("Expected sheet");
  expect((await source.set("A1", "9")).publishable).toBe(true);
}, 30_000);
