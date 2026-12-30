import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type Dimensions = Readonly<Record<string, string>>;
export type Rounding = "half_even" | "half_up" | "floor" | "ceil";
export type TaxRounding = "per_line" | "document_aggregate";
export type SelectionPrecedence = "specificity_first" | "priority_first";
export type Tier = { upToQty?: I64; unitRateMinor: I64 };
export type Price =
  | { mode: "flat_unit"; unitRateMinor: I64 }
  | { mode: "graduated_tiers" | "cliff_tiers"; tiers: readonly Tier[] }
  | { mode: "percent_bps"; rateBps: I64 }
  | { mode: "fixed_fee"; feeMinor: I64 }
  | { mode: "min_max_clamp" };
export type Version = { id: string; effectiveFromMs: I64; effectiveToMs?: I64 };
export type RateRule = Version & {
  dimensions: Dimensions;
  priority: number;
  price: Price;
  minMinor?: I64;
  maxMinor?: I64;
  metadata?: Dimensions;
};
export type TaxRule = Version & {
  dimensions: Dimensions;
  jurisdiction: string;
  ratePpm: I64;
  compoundOn?: readonly string[];
  exemptCategories?: readonly string[];
  taxableBaseCapMinor?: I64;
  taxableBaseFloorMinor?: I64;
  taxableBaseCapScope?: "line" | "unit";
  metadata?: Dimensions;
};
export type RateTable = {
  id: string;
  currency: string;
  selectionPrecedence?: SelectionPrecedence;
  rules: readonly RateRule[];
  taxRules: readonly TaxRule[];
};
export type Snapshot = { engine: "mayotray.rates/1"; schema: 1; tx: Tx; tables: readonly RateTable[] };
export type Edit = { op: "append"; table: RateTable };
export type Change = { element: { named: { namespace: "mayotray.rates"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Line = {
  id: string;
  dimensions: Dimensions;
  discountMinor?: I64;
  exemptionCertRef?: string;
  exemptionRef?: string;
};
export type QuoteLine = Line & { qty: I64; qtyScale: I64; baseMinor?: I64 };
export type TaxLine = Line & { baseMinor: I64; qty?: I64; qtyScale?: I64 };
export type Evaluation<L> = {
  tableId: string;
  asOfMs: I64;
  currency: string;
  rounding: Rounding;
  taxInclusive?: boolean;
  taxRounding: TaxRounding;
  lines: readonly L[];
};
export type Quote = Evaluation<QuoteLine> & { selectionPrecedence?: SelectionPrecedence };
export type Tax = Evaluation<TaxLine>;
export type Slice = { tier: number; qty: I64; unitRateMinor: I64; remainder: I64 };
export type PriceTrace = Version & {
  mode: Price["mode"];
  priority: number;
  specificity: number;
  slices: readonly Slice[];
  denominator: I64;
  remainder: I64;
  roundedMinor: I64;
};
export type TaxTrace = Version & {
  jurisdiction: string;
  ratePpm: I64;
  denominator?: I64;
  taxableBaseMinor: I64;
  compoundedMinor: I64;
  remainder: I64;
  taxMinor: I64;
  exemptionCertRef?: string;
  exemptCategory?: string;
};
export type Totals = { subtotalMinor: I64; discountMinor: I64; netMinor?: I64; taxMinor: I64; totalMinor: I64 };
export type LineResult = Totals & { id: string; trace: { price?: PriceTrace; taxes: readonly TaxTrace[] } };
export type Result = Totals & {
  lines: readonly LineResult[];
  jurisdictions: readonly { jurisdiction: string; taxMinor: I64 }[];
  trace: {
    tableId: string;
    asOfMs: I64;
    currency: string;
    rounding: Rounding;
    taxInclusive?: true;
    selectionPrecedence?: SelectionPrecedence;
    taxRounding: TaxRounding;
    taxes: readonly (Version & { jurisdiction: string; denominator?: I64; remainder: I64; taxMinor: I64 })[];
  };
};
