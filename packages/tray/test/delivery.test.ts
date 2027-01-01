import { expect, it } from "vitest";
import { openTray } from "../src/index.js";
import { memoCurrencyEdits, wasm } from "./harness.js";

async function pair() {
  const tray = await openTray({ wasm: wasm() });
  const source = await tray.create("sheet", "source");
  const target = await tray.create("sheet", "target");
  await source.set("A1", "12");
  const connect = () => tray.link(source.cell("A1"), target.cell("A1"));
  return { tray, source, target, connect };
}

it("scales a minor transform exactly once for a currency_minor slot", async () => {
  const { tray, source } = await pair();
  const cash = await tray.create("doc", "cash", { edits: memoCurrencyEdits() });
  await tray.link(source.cell("A1"), cash.slot("net"), { transform: "minor" });
  expect(await cash.read("net")).toEqual({ kind: "i64Decimal", value: "1200" });
  await source.set("A1", "0");
  expect(await cash.read("net")).toEqual({ kind: "i64Decimal", value: "0" });
});

it("keeps a qualified write off the default tab", async () => {
  const { source } = await pair();
  await source.host.apply({
    requestId: "new-tab", baseTx: (await source.host.head()).tx,
    edits: [{ op: "addSheet", sheetId: 2, name: "Other" }],
  });
  const before = await source.read("A1");
  await expect(source.set("Other!A1", "89")).rejects.toMatchObject({ code: "InvalidEndpoint" });
  expect(() => source.cell("'Other'!A1")).toThrow("InvalidEndpoint");
  await source.set({ sheetId: 2, row: 1, col: 1 }, "89");
  expect(await source.read("A1")).toEqual(before);
  expect(await source.read({ sheetId: 2, row: 1, col: 1 })).toMatchObject({ kind: "floatBits" });
});

it("keeps failed creation out of the document list and subsequent drains", async () => {
  const tray = await openTray({
    wasm: wasm(), authorize: ({ action, doc }) => action !== "create" || doc !== "denied",
  });
  const source = await tray.create("sheet", "source");
  await expect(tray.create("sheet", "denied")).rejects.toMatchObject({ code: "Forbidden" });
  await expect(source.set("A1", "4")).resolves.toMatchObject({ settled: true });
  expect(tray.documents().map(d => d.doc)).toEqual(["source"]);
});

it("retries a deferred write after an unrelated target edit", async () => {
  const { source, target, connect, tray } = await pair();
  const apply = target.host.apply;
  target.host.apply = async () => {
    target.host.apply = apply;
    throw Object.assign(new Error("temporary"), { code: "ResourceExhausted" });
  };
  const first = await connect();
  expect(first.failed[0]?.class).toBe("transient");
  expect(first.pending).toHaveLength(1);
  await target.set("B2", "55");
  expect((await tray.settle()).settled).toBe(true);
  expect(tray.registry().cursors[0]?.lastApplied?.requestId).toBe(first.pending[0]?.requestId);
  expect(await target.read("A1")).toEqual(await source.read("A1"));
});

it("can reinstall the same link at an unchanged source revision", async () => {
  const { tray, source, target, connect } = await pair();
  await connect();
  await tray.unlink(tray.registry().links[0]!.id);
  await target.set("A1", "55");
  await connect();
  expect(await target.read("A1")).toEqual(await source.read("A1"));
});

it("accounts for repeated target conflicts in the bounded retry policy", async () => {
  const { tray, target, connect } = await pair();
  target.host.apply = async () => { throw Object.assign(new Error("busy"), { code: "Conflict" }); };
  await connect();
  for (let i = 0; i < 6; i++) await tray.settle();
  const status = await tray.status();
  expect(status.failed[0]).toMatchObject({ code: "Conflict", attempts: 5, deadLetter: true });
  expect(status.pending).toEqual([]);
  expect(tray.registry().cursors[0]?.retry?.deadLetter).toBe(true);
});

it("observes two unrelated source commits between polls", async () => {
  const { tray, source, connect } = await pair();
  await connect();
  for (const input of ["1", "2"]) {
    await source.host.apply({
      requestId: "other-" + input, baseTx: (await source.host.head()).tx,
      edits: [{ op: "set", sheetId: 1, row: 1, col: 2, input }],
    });
  }
  await tray.settle();
  expect((await tray.settle()).settled).toBe(true);
});

it("observes a metadata-only revision with no projected cells", async () => {
  const { tray, source, connect } = await pair();
  await connect();
  await source.host.apply({
    requestId: "new-tab", baseTx: (await source.host.head()).tx,
    edits: [{ op: "addSheet", sheetId: 2, name: "Other" }],
  });
  expect((await tray.settle()).settled).toBe(true);
});
