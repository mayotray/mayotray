import { expect, it, vi } from "vitest";
import { HostError } from "@mayotray/host";
import { LinkRefusal } from "@mayotray/link";
import { createMemoryCoordinator, openTray, TrayError } from "../src/index.js";
import { authorize, deckEdits, memoCurrencyEdits, memoEdits, wasm } from "./harness.js";

it("links a plain number into a doc text slot and a currency_minor slot", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const memo = await tray.create("doc", "memo", { edits: memoEdits() });
  const cash = await tray.create("doc", "cash", { edits: memoCurrencyEdits() });
  await model.set("B2", "12");
  await tray.link(model.cell("B2"), memo.slot("revenue"));
  await tray.link(model.cell("B2"), cash.slot("net"));
  expect(await memo.read("revenue")).toEqual({ kind: "text", value: "12" });
  expect(await cash.read("net")).toEqual({ kind: "i64Decimal", value: "1200" });
}, 30_000);

it("rejects incompatible transforms and duplicate targets at link time", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const cash = await tray.create("doc", "cash", { edits: memoCurrencyEdits() });
  const memo = await tray.create("doc", "memo", { edits: memoEdits() });
  await expect(tray.link(model.cell("A1"), cash.slot("net"), { transform: "currency:USD" }))
    .rejects.toMatchObject({ name: "TrayError", code: "IncompatibleLink" });
  await expect(tray.link(model.cell("A1"), memo.slot("revenue"), { transform: "nope" }))
    .rejects.toMatchObject({ name: "TrayError", code: "InvalidTransform" });
  await tray.link(model.cell("A1"), memo.slot("revenue"));
  await expect(tray.link(model.cell("B1"), memo.slot("revenue")))
    .rejects.toMatchObject({ name: "TrayError", code: "DuplicateTarget" });
}, 30_000);

it("detects a cycle through a range interior and keeps other links delivering", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const other = await tray.create("sheet", "other");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("A5", "3");
  await other.set("B1", "=SUM(A1:A10)");
  await tray.link(model.cell("A5"), other.cell("A5"));
  await tray.link(model.cell("A5"), deck.slot("revenue"));
  const before = tray.registry();
  await expect(tray.link(other.cell("B1"), model.cell("A5"))).rejects.toMatchObject({
    name: "LinkRefusal",
    code: "CycleDetected",
  });
  expect(LinkRefusal).toBeDefined();
  expect(tray.registry()).toEqual(before);
  expect(await deck.read("revenue")).toEqual(await model.read("A5"));
}, 30_000);

it("isolates a cycle introduced by a later formula edit", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const other = await tray.create("sheet", "other");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("A1", "8");
  await other.set("B1", "1");
  await tray.link(model.cell("A1"), other.cell("A1"));
  await tray.link(other.cell("B1"), model.cell("A1"));
  await tray.link(model.cell("A1"), deck.slot("revenue"));
  await other.set("B1", "=A1");
  const status = await tray.status();
  expect(status.failed.some(item => item.code === "CycleDetected")).toBe(true);
  await model.set("B2", "4");
  await tray.link(model.cell("B2"), deck.slot("check"));
  expect(await deck.read("check")).toEqual(await model.read("B2"));
}, 30_000);

it("does not re-apply setup edits when recreating an existing document", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const first = await tray.create("sheet", "model");
  await first.set("A1", "7");
  const before = await first.read("A1");
  const revision = await first.host.head();
  const again = await tray.create("sheet", "model", {
    edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "99" }],
  });
  expect(await again.read("A1")).toEqual(before);
  expect(await first.host.head()).toEqual(revision);
}, 30_000);

it("quotes text so sheet targets keep text instead of parsing it as a formula or number", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const src = await tray.create("sheet", "src");
  const dst = await tray.create("sheet", "dst");
  await src.set("A1", "'1200");
  await src.set("A2", "'=1+1");
  await src.set("A3", "'TRUE");
  await tray.install({
    links: [
      { source: { doc: "src", cell: "A1" }, target: { doc: "dst", cell: "A1" } },
      { source: { doc: "src", cell: "A2" }, target: { doc: "dst", cell: "A2" } },
      { source: { doc: "src", cell: "A3" }, target: { doc: "dst", cell: "A3" } },
    ],
  });
  expect(await dst.read("A1")).toEqual({ kind: "text", value: "1200" });
  expect(await dst.read("A2")).toEqual({ kind: "text", value: "=1+1" });
  expect(await dst.read("A3")).toEqual({ kind: "text", value: "TRUE" });
}, 30_000);

it("picks up edits made through the underlying host and keeps listener errors isolated", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("B2", "1");
  await tray.link(model.cell("B2"), deck.slot("revenue"));
  const sub = tray.subscribe(() => { throw new Error("listener boom"); });
  const head = await model.host.head();
  await model.host.apply({
    requestId: "direct-edit",
    baseTx: head.tx,
    edits: [{ op: "set", sheetId: 1, row: 2, col: 2, input: "42" }],
    txMeta: { cause: "event" },
  });
  await tray.settle();
  expect(await deck.read("revenue")).toEqual(await model.read("B2"));
  await sub.poll();
  sub.unsubscribe();
}, 30_000);

it("isolates Forbidden deliveries from the rest of the tray", async () => {
  const applies = new Map<string, number>();
  const tray = await openTray({
    wasm: wasm(),
    actor: "analyst",
    authorize: ({ doc, action }) => {
      if (doc !== "blocked" || action !== "apply") return true;
      const n = (applies.get(doc) ?? 0) + 1;
      applies.set(doc, n);
      return n === 1;
    },
  });
  const model = await tray.create("sheet", "model");
  const live = await tray.create("slides", "live", { edits: deckEdits("Live") });
  const blocked = await tray.create("slides", "blocked", { edits: deckEdits("Blocked") });
  await model.set("B2", "5");
  await tray.link(model.cell("B2"), live.slot("revenue"));
  await tray.link(model.cell("B2"), blocked.slot("revenue"));
  await model.set("B2", "9");
  expect(await live.read("revenue")).toEqual(await model.read("B2"));
  const status = await tray.status();
  expect(status.failed.some(item => item.code === "Forbidden" && item.class === "authorization")).toBe(true);
  expect(HostError).toBeDefined();
  expect(TrayError).toBeDefined();
}, 30_000);

it("drops pending outbox rows when a link is removed", async () => {
  const coordinator = createMemoryCoordinator();
  coordinator.stage({
    requestId: "pending-1",
    action: "deliver",
    linkId: "gone",
    sourceDoc: "model",
    sourceRev: { tx: "1", digest: "a".repeat(64), engine: "mayotray.sheet/1" },
    targetDoc: "q1",
    targetBase: { tx: "0", digest: "b".repeat(64), engine: "mayotray.slides/1" },
    command: "{\"requestId\":\"pending-1\"}",
  });
  expect(coordinator.pending()).toHaveLength(1);
  coordinator.dropPending("gone");
  expect(coordinator.pending()).toEqual([]);
});

it("bounds feedback through the handler's own tray without async context", async () => {
  vi.resetModules();
  vi.doMock("#context", () => import("../src/context.js"));
  try {
    const { openTray } = await import("../src/index.js");
    const errors: unknown[] = [];
    const tray = await openTray({ wasm: wasm(), onHandlerError: error => { errors.push(error); } });
    const model = await tray.create("sheet", "model");
    let runs = 0;
    tray.handle({ types: ["settled"] }, async (_event, own) => {
      await new Promise(resolve => { setTimeout(resolve); });
      if (++runs < 30) await own.settle();
    });
    await model.set("A1", "1");
    await vi.waitFor(() => expect(errors).toMatchObject([{ code: "HandlerLoop" }]));
    expect(runs).toBe(16);
  } finally {
    vi.doUnmock("#context");
    vi.resetModules();
  }
});
