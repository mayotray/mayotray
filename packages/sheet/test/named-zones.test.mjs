import { createSheetKit } from "@mayotray/sheet";
import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { expect, it } from "vitest";

const sheet = createSheetKit(loadSheetWasm("tier3_full"));
const xlsx = createXlsxCodec({ wasm: loadXlsxWasm() });
const csv = createSheetCsvCodec({ wasm: loadSheetCsvWasm() });
const context = timeZone => ({ clockMs: "1710052200000", seed: "9007199254740993", timeZone, tzVersion: "2026e" });
const set = (col, input) => ({ op: "set", sheetId: 1, row: 1, col, input });

it.each(["America/Chicago", "+05:30"])("carries a full-tier %s workbook through XLSX and CSV", timeZone => {
  const ctx = context(timeZone);
  const { state } = sheet.apply({
    ...sheet.init({ ctx, names: [] }), baseTx: "0", ctx,
    edits: [set(1, "Zone"), set(2, '=INFO("timezone")'), set(3, "=HOUR(NOW())")],
  });
  expect(state.cells[1].value).toEqual(["text", timeZone]);

  const { snapshot, losses } = xlsx.import({ bytes: xlsx.export(state), ctx });
  expect(losses).toEqual([]);
  expect(snapshot.ctx).toEqual(ctx);
  expect(snapshot.cells).toEqual(state.cells);
  expect(sheet.validate({ state: snapshot })).toEqual({ tx: snapshot.tx });

  const { bytes } = csv.export(state, { partial: true });
  const hour = timeZone === "+05:30" ? "12" : "0";
  expect(new TextDecoder().decode(bytes)).toContain(`,${hour}`);
  const imported = csv.import("id,item\r\n001,Tea\r\n", { ctx }).snapshot;
  expect(imported.ctx).toEqual(ctx);
  expect(sheet.validate({ state: imported })).toEqual({ tx: "0" });
  expect(csv.export(imported).losses).toEqual([]);
});

it.each(["America/Unknown", "+25:00"])("refuses the unknown zone %s at every codec", timeZone => {
  const ctx = context(timeZone);
  const valid = csv.import("a\r\n", { ctx: context("UTC") }).snapshot;
  const forged = { ...valid, ctx };
  const refusal = expect.objectContaining({ code: "InvalidContext" });
  expect(() => xlsx.export(forged)).toThrowError(refusal);
  expect(() => xlsx.import({ bytes: xlsx.export(valid), ctx })).toThrowError(refusal);
  expect(() => csv.export(forged)).toThrowError(refusal);
  expect(() => csv.import("a\r\n", { ctx })).toThrowError(refusal);
});
