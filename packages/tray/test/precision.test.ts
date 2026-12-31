import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyTransform, coerceForExpectation, openTray, scalarToSheetInput, type Tray } from "../src/index.js";
import { openSqliteTray } from "../src/sqlite.js";
import { mapScalar } from "../src/transforms.js";
import { bitsFromFloat } from "../src/values.js";
import { actor, authorize, deckEdits, memoCurrencyEdits, memoEdits, wasm, whole } from "./harness.js";

const integer = (value: string) => ({ kind: "i64Decimal" as const, value });
const text = (value: string) => ({ kind: "text" as const, value });
const number = (value: number) => ({ kind: "floatBits" as const, value: bitsFromFloat(value) });

it("formats decimal ties away from zero and requires exact, bounded integer conversions", () => {
  expect(applyTransform("number:0", number(-2.5))).toEqual(text("-3"));
  expect(applyTransform("currency", number(-0))).toEqual(text("USD 0.00"));
  expect(applyTransform("number:10", number(1e-9))).toEqual(text("0.0000000010"));
  expect(applyTransform("currency", integer("-9223372036854775808"))).toEqual(text("USD -9223372036854775808.00"));
  expect(applyTransform("minor", text("92233720368547758.07"))).toEqual(integer("9223372036854775807"));
  expect(applyTransform("minor", text("-92233720368547758.08"))).toEqual(integer("-9223372036854775808"));
  for (const value of ["92233720368547758.08", "-92233720368547758.09", "1.005", "01", "-0", "1e-9"]) {
    expect(() => applyTransform("minor", text(value))).toThrow("InvalidTransform");
  }
  for (const transform of ["minor:11", "minor:+2", "minor:0x2", "number:1e1"]) {
    expect(() => applyTransform(transform, number(1))).toThrow("InvalidTransform");
  }
  for (const transform of ["identity", "i64", "minor", "currency"]) {
    expect(applyTransform(transform, number(Infinity))).toEqual({ kind: "errorCode", value: "#NUM!" });
  }
  const money = { expected: "currency_minor" as const };
  expect(coerceForExpectation(integer("7"), money)).toEqual(integer("700"));
  expect(coerceForExpectation(integer("7"), money, money)).toEqual(integer("7"));
  expect(mapScalar(integer("7"), "minor:2", money, money)).toEqual(integer("7"));
  expect(mapScalar(integer("7"), "currency", money, {})).toEqual(text("USD 0.07"));
  expect(mapScalar(integer("7"), "i64", { expected: "i64" }, money)).toEqual(integer("700"));
  expect(() => mapScalar(integer("7"), "minor:3", money, {})).toThrow("IncompatibleLink");
  expect(scalarToSheetInput(number(-0))).toBe("-0");
  expect(scalarToSheetInput(integer("-9223372036854775808"))).toBe("-9223372036854775808");
  expect(() => scalarToSheetInput(applyTransform("i64", text("9007199254740993")))).toThrow("TypeMismatch");
  expect(() => scalarToSheetInput(integer("9223372036854775808"))).toThrow("InvalidScalar");
});

async function assertDelivered(tray: Tray, ids: string[]) {
  expect(await tray.settle()).toMatchObject({ settled: true, pending: [], failed: [] });
  const { links, cursors } = tray.registry();
  expect(links.map(link => link.id).sort()).toEqual([...ids].sort());
  expect(cursors).toHaveLength(ids.length);
  for (const link of links) {
    const cursor = cursors.find(item => item.linkId === link.id);
    const head = await tray.host(link.source.doc).head();
    expect(cursor?.retry).toBeNull();
    expect(cursor?.observedThrough ?? cursor?.lastApplied?.sourceRev).toEqual(head);
    if (links.filter(other => other.target.doc === link.target.doc).length === 1) {
      expect(cursor?.lastApplied?.targetTx).toBe((await tray.host(link.target.doc).head()).tx);
    }
  }
}

describe.each(["memory", "sqlite"])("%s scalar delivery", store => {
  async function exercise(run: (tray: Tray) => Promise<void>, verify: (tray: Tray) => Promise<void>) {
    const options = { wasm: wasm(), actor, authorize };
    if (store === "memory") {
      const tray = await openTray(options);
      await run(tray);
      await verify(tray);
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "mayotray-precision-"));
    const path = join(dir, "state.sqlite");
    try {
      {
        using tray = await openSqliteTray({ ...options, path });
        await run(tray);
      }
      using restored = await openSqliteTray({ ...options, path });
      await verify(restored);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("preserves all Sheet literals including empty text, quotes, signed formulas and padded tokens", async () => {
    const values = ["", "'", "'A", "+1+2", "-hello", ".5", " TRUE ", " #N/A ", "=1+1", " -3 "];
    const links = values.map((_, i) => ({
      id: `lit${i}`, source: { doc: "source", cell: `A${i + 1}` }, target: { doc: "target", cell: `B${i + 1}` },
    }));
    await exercise(async tray => {
      await tray.create("sheet", "source", {
        edits: values.map((value, i) => ({ op: "set", sheetId: 1, row: i + 1, col: 1, input: `'${value}` })),
      });
      await tray.create("sheet", "target");
      await tray.install({ links });
    }, async tray => {
      await assertDelivered(tray, links.map(link => link.id));
      expect((await tray.host("source").head()).tx).toBe("1");
      expect((await tray.host("target").head()).tx).toBe(String(values.length));
      expect(tray.registry().cursors.map(c => c.lastApplied?.targetTx).sort())
        .toEqual(values.map((_, i) => String(i + 1)).sort());
      for (const [i, { source, target }] of links.entries()) {
        expect(await tray.open(source.doc).read(source.cell)).toEqual(text(values[i]!));
        expect(await tray.open(target.doc).read(target.cell)).toEqual(text(values[i]!));
      }
    });
  }, 30_000);

  it("distinguishes whole i64 from minor units and rejects a conflicting scale before installation", async () => {
    const amounts = { units: "12", major: "1200", implicit: "1234", explicit: "1234", copied: "1234", repeated: "1234" };
    const net = (doc: string) => ({ doc, slot: "net" });
    await exercise(async tray => {
      const source = await tray.create("sheet", "model");
      await source.set("A1", "12");
      await source.set("B1", "12.34");
      await tray.create("doc", "units", { edits: [whole] });
      for (const doc of ["major", "implicit", "explicit", "copied", "repeated", "unused"]) {
        await tray.create("doc", doc, { edits: memoCurrencyEdits() });
      }
      await tray.install({ links: [
        { id: "units", source: { doc: "model", cell: "A1" }, target: net("units") },
        { id: "major", source: net("units"), target: net("major") },
        { id: "implicit", source: { doc: "model", cell: "B1" }, target: net("implicit") },
        { id: "explicit", source: { doc: "model", cell: "B1" }, target: net("explicit"), transform: "minor:2" },
        { id: "copied", source: net("implicit"), target: net("copied") },
        { id: "repeated", source: net("explicit"), target: net("repeated"), transform: "minor" },
      ] });
      const before = tray.registry();
      await expect(tray.install({ links: [
        { source: { doc: "model", cell: "B1" }, target: net("unused"), transform: "minor:3" },
      ] })).rejects.toMatchObject({ code: "IncompatibleLink" });
      expect(tray.registry()).toEqual(before);
    }, async tray => {
      await assertDelivered(tray, Object.keys(amounts));
      expect(await tray.open("model").read("A1")).toEqual(number(12));
      expect(await tray.open("model").read("B1")).toEqual(number(12.34));
      expect((await tray.host("unused").head()).tx).toBe("1");
      for (const [doc, amount] of Object.entries(amounts)) {
        expect(await tray.open(doc).read("net")).toEqual(integer(amount));
        expect((await tray.host(doc).head()).tx).toBe("2");
      }
    });
  }, 30_000);

  it("formats ties and exponents without tolerating a fraction of a minor unit", async () => {
    await exercise(async tray => {
      const source = await tray.create("sheet", "model");
      const amount = await tray.create("doc", "amount", { edits: memoCurrencyEdits() });
      const label = await tray.create("doc", "label", { edits: memoEdits() });
      await source.set("A1", "12.34");
      await tray.link(source.cell("A1"), amount.slot("net"), { id: "amount" });
      await tray.link(source.cell("A1"), label.slot("revenue"), { id: "label", transform: "currency" });
      for (const [input, shown] of [
        ["1.005", "1.01"], ["-1.005", "-1.01"], ["1e-9", "0.00"],
        ["5000000.004", "5000000.00"], ["1e21", "1000000000000000000000.00"],
      ] as const) {
        const status = await source.set("A1", input);
        expect(status).toMatchObject({ settled: false, pending: [], failed: [
          { linkId: "amount", code: "TypeMismatch", deadLetter: true },
        ] });
        expect(await label.read("revenue")).toEqual(text(`USD ${shown}`));
        expect(await amount.read("net")).toEqual(integer("1234"));
        expect((await amount.host.head()).tx).toBe("2");
        expect(tray.registry().cursors.find(c => c.linkId === "amount")).toMatchObject({
          lastApplied: { sourceRev: { tx: "1" }, targetTx: "2" },
          retry: { sourceRev: await source.host.head(), deadLetter: true },
        });
      }
      await source.set("A1", "-0.01");
    }, async tray => {
      await assertDelivered(tray, ["amount", "label"]);
      expect(await tray.open("model").read("A1")).toEqual(number(-0.01));
      expect(await tray.open("amount").read("net")).toEqual(integer("-1"));
      expect((await tray.host("amount").head()).tx).toBe("3");
      expect(await tray.open("label").read("revenue")).toEqual(text("USD -0.01"));
      expect((await tray.host("label").head()).tx).toBe("8");
    });
  }, 30_000);

  it("refuses only inexact i64 writes to Sheet and keeps exact text and cursor evidence", async () => {
    await exercise(async tray => {
      const source = await tray.create("sheet", "source");
      const units = await tray.create("doc", "units", { edits: [whole] });
      const label = await tray.create("doc", "label", { edits: memoEdits() });
      const target = await tray.create("sheet", "target");
      await source.set("A1", "'9007199254740992");
      await tray.link(source.cell("A1"), units.slot("net"), { id: "units", transform: "i64" });
      await tray.link(units.slot("net"), target.cell("A1"), { id: "toSheet" });
      await tray.link(units.slot("net"), label.slot("revenue"), { id: "label", transform: "currency:USD" });
      for (const value of ["9007199254740993", "9223372036854775807"]) {
        const status = await source.set("A1", `'${value}`);
        expect(status).toMatchObject({ settled: false, pending: [], failed: [
          { linkId: "toSheet", code: "TypeMismatch", deadLetter: true },
        ] });
        expect(await source.read("A1")).toEqual(text(value));
        expect(await units.read("net")).toEqual(integer(value));
        expect(await label.read("revenue")).toEqual(text(`USD ${value}.00`));
        expect(await target.read("A1")).toEqual(number(2 ** 53));
        expect((await target.host.head()).tx).toBe("1");
      }
    }, async tray => {
      expect(await tray.settle()).toMatchObject({ settled: false, pending: [], failed: [
        { linkId: "toSheet", code: "TypeMismatch", deadLetter: true },
      ] });
      expect(tray.registry().links.map(link => link.id).sort()).toEqual(["label", "toSheet", "units"]);
      expect(tray.registry().cursors.find(c => c.linkId === "toSheet")).toMatchObject({
        lastApplied: { sourceRev: { tx: "2" }, targetTx: "1" },
        retry: { sourceRev: await tray.host("units").head(), deadLetter: true },
      });
      expect((await tray.host("target").head()).tx).toBe("1");
      expect(await tray.open("label").read("revenue")).toEqual(text("USD 9223372036854775807.00"));
      const source = tray.open("source");
      if (source.kind !== "sheet") throw new Error("expected a sheet");
      await source.set("A1", "0");
      await assertDelivered(tray, ["label", "toSheet", "units"]);
      expect(await tray.open("units").read("net")).toEqual(integer("0"));
      expect(await tray.open("target").read("A1")).toEqual(number(0));
      expect((await tray.host("target").head()).tx).toBe("2");
    });
  }, 30_000);

  it("requires physical slots and an explicit unbind when switching document sources", async () => {
    await exercise(async tray => {
      const first = await tray.create("sheet", "first");
      const next = await tray.create("sheet", "next");
      await first.set("A1", "original");
      await next.set("A1", "replacement");
      for (const target of [
        await tray.create("doc", "memo", { edits: memoEdits() }),
        await tray.create("slides", "deck", { edits: deckEdits("Title") }),
      ]) {
        const before = tray.registry();
        await expect(tray.link(first.cell("A1"), target.slot("missing"))).rejects.toMatchObject({ code: "InvalidEndpoint" });
        await expect(tray.link(target.slot("missing"), first.cell("A1"))).rejects.toMatchObject({ code: "InvalidEndpoint" });
        expect(tray.registry()).toEqual(before);
        expect((await target.host.head()).tx).toBe("1");
        await tray.link(first.cell("A1"), target.slot("revenue"), { id: "old" });
        await tray.unlink("old");
        await expect(tray.link(next.cell("A1"), target.slot("revenue"))).rejects.toMatchObject({ name: "TrayError" });
        expect(tray.registry()).toEqual(before);
        expect(await target.read("revenue")).toEqual(text("original"));
        expect((await target.host.head()).tx).toBe("2");
        await target.host.apply({
          requestId: "release", baseTx: "2", edits: [{ op: "unbind", slotKey: "revenue" }],
        });
        await tray.link(next.cell("A1"), target.slot("revenue"), { id: target.doc });
      }
    }, async tray => {
      await assertDelivered(tray, ["deck", "memo"]);
      for (const doc of ["deck", "memo"]) {
        expect(await tray.open(doc).read("revenue")).toEqual(text("replacement"));
        expect((await tray.host(doc).head()).tx).toBe("4");
      }
    });
  }, 30_000);
});
