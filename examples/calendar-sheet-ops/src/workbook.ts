import assert from "node:assert/strict";
import type { Dependency, ElementRef, LinkClient } from "@mayotray/link";
import type { Edit, SheetKit, Snapshot } from "@mayotray/sheet";
import type { Metrics } from "./studio.js";

export const metricsRange = { sheetRange: { sheetId: 1, r1: 2, c1: 2, r2: 7, c2: 2 } };
const addr = (row: number, col = 2, sheetId = 1) => ({ sheetId, row, col });
const set = (row: number, input: string, col?: number): Edit => ({ op: "set", ...addr(row, col), input });
const rows: [number, string, string?][] = [
  [1, "Lakeside mobile bike service | March 13–16, 2027"],
  [2, "Scheduled staff minutes"],
  [3, "Weekend employee minutes"],
  [4, "Contractor minutes"],
  [5, "Booked lead-mechanic minutes"],
  [6, "Confirmed fleet assessments"],
  [7, "Operating days"],
  [9, "Regular employee cents per minute", "50"],
  [10, "Weekend employee cents per minute", "75"],
  [11, "Contractor cents per minute", "100"],
  [12, "Revenue cents per assessment", "70000"],
  [14, "Scheduled staff hours", "=B2/60"],
  [15, "Staff utilization (basis points)", "=IF(B2=0,0,ROUND(B5/B2*10000,0))"],
  [16, "Labor cost (USD cents)", "=(B2-B3-B4)*B9+B3*B10+B4*B11"],
  [17, "Billable revenue (USD cents)", "=B6*B12"],
  [18, "Gross margin (USD cents)", "=B17-B16"],
  [19, "Gross margin rate (basis points)", "=IF(B17=0,0,ROUND(B18/B17*10000,0))"],
];

export const workbookSetup = rows.flatMap(([row, label, input]) =>
  input === undefined ? [set(row, label, 1)] : [set(row, label, 1), set(row, input)]);

export function formulaDependencies(doc: string): Dependency[] {
  return rows.flatMap(([row, , input]) => input?.startsWith("=")
    ? [...new Set(input.match(/B\d+/g))].map(ref => ({
      doc, input: { sheetCell: addr(Number(ref.slice(1))) }, output: { sheetCell: addr(row) },
    }))
    : []);
}

export function mapMetrics(link: LinkClient, target: ElementRef, metrics: Metrics): Edit[] {
  assert.deepEqual(target, metricsRange, "the mapping may write only its registered range");
  assert.ok("sheetRange" in target);
  const { sheetId, r1, c1, r2 } = target.sheetRange;
  const values = [
    metrics.scheduledMinutes, metrics.weekendEmployeeMinutes, metrics.contractorMinutes,
    metrics.bookedMinutes, metrics.bookedSlots, metrics.operatingDays,
  ];
  assert.equal(values.length, r2 - r1 + 1);
  return values.map((value, offset) => {
    assert.ok(Number.isSafeInteger(value) && value >= 0);
    const scalar = link.validateScalar({ kind: "i64Decimal", value: String(value) });
    return { op: "set", ...addr(r1 + offset, c1, sheetId), input: scalar.value };
  });
}

export function readOperations(kit: SheetKit, state: Snapshot) {
  assert.deepEqual(kit.integrity({ state }), { cycles: [] });
  assert.ok(state.cells.every(cell => cell.value[0] !== "error"), "no workbook formula errors");
  function numberAt(row: number) {
    const value = kit.read({ state, ...addr(row), height: 1, width: 1 }).rows[0]?.[0];
    assert.ok(value?.[0] === "number", `non-numeric B${row}`);
    const bits = new DataView(new ArrayBuffer(8));
    bits.setBigUint64(0, BigInt(`0x${value[1]}`));
    const number = bits.getFloat64(0);
    assert.ok(Number.isFinite(number), `non-finite B${row}`);
    return number;
  }
  return {
    scheduledHours: numberAt(14),
    utilizationBasisPoints: numberAt(15),
    laborCostCents: numberAt(16),
    billableRevenueCents: numberAt(17),
    grossMarginCents: numberAt(18),
    grossMarginBasisPoints: numberAt(19),
  };
}
