import { createSheetKit } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { expect, expectTypeOf, it } from "vitest";

it("preserves the typed XLSX byte overload and exposes reports on explicit boundary calls", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const sheet = createSheetKit(loadSheetWasm("tier0_calc"));
  const { state } = sheet.apply({
    ...sheet.init({ ctx, names: [] }), baseTx: "0", ctx,
    edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "=42" }],
  });
  const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
  const bytes = codec.export(state);
  expectTypeOf(bytes).toEqualTypeOf<ArrayBuffer>();
  expect(codec.export(state, {})).toEqual({ bytes, losses: [] });
  expect(codec.import(bytes, ctx)).toEqual({ snapshot: state, staleFormulaCells: [] });
  expect(codec.import({ bytes, ctx })).toEqual({ snapshot: state, staleFormulaCells: [], losses: [] });
  expect(codec.import(bytes, ctx, {})).toEqual(codec.import({ bytes, ctx }));
});
