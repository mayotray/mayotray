import { expect, it } from "vitest";
import {
  createRates, type PriceTrace, type QuoteLine, type RateRule, type Result, type Rounding,
  type Slice, type Tax, type TaxLine, type TaxRule, type TaxTrace, type Tier, type Version,
} from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

const kit = createRates({ wasm: loadRatesWasm() });
const ctx = { clockMs: "10000", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = kit.init({ ctx }).state;
const table = { id: "retail", currency: "USD" };
const append = (rules: RateRule[], taxRules: TaxRule[], state = empty) => kit.apply({
  state, ctx, baseTx: state.tx, edits: [{ op: "append", table: { ...table, rules, taxRules } }],
}).state;

function random(seed: number) {
  return (n: number) => {
    seed = seed * 48271 % 2147483647;
    return seed % n;
  };
}

const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
const min = (a: bigint, b: bigint) => a < b ? a : b;
const version = ({ id, effectiveFromMs, effectiveToMs }: Version) => ({
  id, effectiveFromMs, ...(effectiveToMs === undefined ? {} : { effectiveToMs }),
});

function round(n: bigint, d: bigint, mode: Rounding) {
  const low = n / d, high = (n + d - 1n) / d;
  if (mode === "floor") return low;
  if (mode === "ceil") return high;
  const distances = n - low * d - (high * d - n);
  if (!distances) return mode === "half_even" && low % 2n === 0n ? low : high;
  return distances < 0n ? low : high;
}

function price(line: QuoteLine, rule: RateRule, rounding: Rounding) {
  const { price, priority, dimensions, minMinor, maxMinor } = rule;
  const qty = BigInt(line.qty), scale = BigInt(line.qtyScale);
  const slices: Slice[] = [];
  let numerator = 0n, denominator = 1n;
  if (price.mode === "fixed_fee") numerator = BigInt(price.feeMinor);
  else if (price.mode === "min_max_clamp") numerator = BigInt(line.baseMinor!);
  else if (price.mode === "percent_bps") {
    numerator = BigInt(line.baseMinor!) * BigInt(price.rateBps);
    denominator = 10_000n;
  } else {
    denominator = scale;
    const tiers: readonly Tier[] = price.mode === "flat_unit" ? [price] : price.tiers;
    const ends = tiers.map(t => t.upToQty === undefined ? qty : BigInt(t.upToQty) * scale);
    const last = ends.findIndex(end => end >= qty);
    for (let tier = price.mode === "cliff_tiers" ? last : 0; tier <= last; tier++) {
      const start = price.mode === "cliff_tiers" || !tier ? 0n : ends[tier - 1]!;
      const units = min(ends[tier]!, qty) - start;
      const { unitRateMinor } = tiers[tier]!;
      const amount = units * BigInt(unitRateMinor);
      numerator += amount;
      slices.push({ tier, qty: String(units), unitRateMinor, remainder: String(amount % scale) });
    }
  }
  const rounded = round(numerator, denominator, rounding);
  const trace: PriceTrace = {
    ...version(rule), mode: price.mode, priority, specificity: Object.keys(dimensions).length, slices,
    denominator: String(denominator), remainder: String(numerator % denominator), roundedMinor: String(rounded),
  };
  let subtotal = rounded;
  if (minMinor !== undefined && subtotal < BigInt(minMinor)) subtotal = BigInt(minMinor);
  if (maxMinor !== undefined) subtotal = min(subtotal, BigInt(maxMinor));
  return { trace, baseMinor: String(subtotal) };
}

function totals(base: bigint, discount: bigint, tax: bigint) {
  return { subtotalMinor: String(base), discountMinor: String(discount), taxMinor: String(tax),
    totalMinor: String(base - discount + tax) };
}

const unit = 1_000_000n;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function taxes({ lines, taxInclusive, ...request }: Tax, rules: TaxRule[]): Result {
  if (taxInclusive) throw new Error("Expected tax-exclusive bases");
  const receipts = lines.map((): TaxTrace[] => []);
  const summaries: Result["trace"]["taxes"][number][] = [];
  const jurisdictions = new Map<string, bigint>();
  for (const rule of rules) {
    const { jurisdiction, ratePpm, taxableBaseCapMinor, compoundOn, exemptCategories } = rule;
    const entries = lines.flatMap((line, i) => {
      if (Object.entries(rule.dimensions).some(([k, v]) => line.dimensions[k] !== v)) return [];
      const cert = line.exemptionCertRef ?? line.exemptionRef;
      const category = exemptCategories?.find(c => c === line.dimensions.taxCategory);
      const prior = sum(receipts[i]!.filter(t => compoundOn?.includes(t.id)).map(t => BigInt(t.taxMinor)));
      const net = BigInt(line.baseMinor) - BigInt(line.discountMinor ?? 0) + prior;
      const base = cert || category ? 0n : min(net, BigInt(taxableBaseCapMinor ?? net));
      const n = base * BigInt(ratePpm);
      return [{ id: line.id, i, n, trace: {
        ...version(rule), jurisdiction, ratePpm, compoundedMinor: String(prior),
        taxableBaseMinor: String(base), remainder: String(n % unit),
        ...(cert ? { exemptionCertRef: cert } : {}), ...(category ? { exemptCategory: category } : {}),
      } }];
    });
    const exact = sum(entries.map(e => e.n));
    const extra = round(exact, unit, request.rounding) - sum(entries.map(e => e.n / unit));
    const order = entries.toSorted((a, b) => Number(b.n % unit - a.n % unit) || compare(a.id, b.id));
    const winners = new Set(order.slice(0, Number(extra)));
    const tax = sum(entries.map(e => {
      const amount = request.taxRounding === "per_line" ? round(e.n, unit, request.rounding)
        : e.n / unit + BigInt(winners.has(e));
      receipts[e.i]!.push({ ...e.trace, taxMinor: String(amount) });
      return amount;
    }));
    jurisdictions.set(jurisdiction, (jurisdictions.get(jurisdiction) ?? 0n) + tax);
    summaries.push({ ...version(rule), jurisdiction, remainder: String(exact % unit), taxMinor: String(tax) });
  }
  const results = lines.map((line, i) => {
    const taxes = receipts[i]!;
    return { id: line.id, trace: { taxes },
      ...totals(BigInt(line.baseMinor), BigInt(line.discountMinor ?? 0), sum(taxes.map(t => BigInt(t.taxMinor)))) };
  });
  return {
    ...totals(sum(results.map(l => BigInt(l.subtotalMinor))), sum(results.map(l => BigInt(l.discountMinor))),
      sum([...jurisdictions.values()])),
    lines: results, trace: { ...request, taxes: summaries },
    jurisdictions: [...jurisdictions].map(([jurisdiction, tax]) => ({ jurisdiction, taxMinor: String(tax) })),
  };
}

function ordered(result: Result) {
  const byId = (a: Version, b: Version) => compare(a.id, b.id);
  return {
    ...result, trace: { ...result.trace, taxes: result.trace.taxes.toSorted(byId) },
    jurisdictions: result.jurisdictions.toSorted((a, b) => compare(a.jurisdiction, b.jurisdiction)),
    lines: result.lines.map(({ trace, ...l }) => ({ ...l, trace: { ...trace, taxes: trace.taxes.toSorted(byId) } })),
  };
}

const city: TaxRule = {
  id: "city", effectiveFromMs: "0", dimensions: { state: "NY" }, jurisdiction: "NYC", ratePpm: "88750",
};
const modes: Rounding[] = ["half_even", "half_up", "floor", "ceil"];

it.each(modes)("matches 52 seeded bracket, cliff, retroactive and compound tax documents under %s", rounding => {
  for (let trial = 0; trial < 52; trial++) {
    const seed = 30101 + 52 * modes.indexOf(rounding) + trial;
    const draw = random(seed);
    const from = 100 + draw(500), to = from + 2 + draw(100), future = to + 1 + draw(100);
    const retro = { effectiveFromMs: String(from), effectiveToMs: String(to) };
    const at = [from - 1, from, to - 1, to, future - 1, future, future + draw(100)][trial % 7]!;
    const request: Omit<Tax, "lines"> = {
      tableId: table.id, currency: table.currency, asOfMs: String(at), rounding,
      taxRounding: trial % 2 ? "document_aggregate" : "per_line",
    };
    const first = 2 + draw(15), second = first + 1 + draw(12);
    const rate = () => String(1 + draw(800));
    const tiers = () => [
      { upToQty: String(first), unitRateMinor: rate() },
      { upToQty: String(second), unitRateMinor: rate() }, { unitRateMinor: rate() },
    ];
    const graduated: RateRule = {
      id: "meter", effectiveFromMs: "0", priority: -1 - draw(10), dimensions: { sku: "meter", channel: "shop" },
      price: { mode: "graduated_tiers", tiers: tiers() }, minMinor: "50", maxMinor: String(1000 + draw(15000)),
    };
    const fallback: RateRule = { ...graduated, id: "default", priority: 100, dimensions: { sku: "meter" },
      price: { mode: "graduated_tiers", tiers: tiers() } };
    const correction: RateRule = { ...graduated, ...retro, price: { mode: "graduated_tiers", tiers: tiers() } };
    const renewal: RateRule = { ...graduated, effectiveFromMs: String(future),
      price: { mode: "graduated_tiers", tiers: tiers() } };
    const cliff: RateRule = { ...graduated, id: "pack", priority: draw(11) - 5, dimensions: { sku: "pack" },
      price: { mode: "cliff_tiers", tiers: tiers() } };
    const runnerUp = { ...cliff, id: "club", dimensions: { plan: "club" }, priority: -6 - draw(10) };
    const tied = { ...cliff, id: "promo", dimensions: { plan: "promo" } };
    const county: TaxRule = { ...city, id: "county", jurisdiction: "county", exemptCategories: ["food"],
      ratePpm: String(1000 + draw(50000)), taxableBaseCapMinor: String(200 + draw(5000)) };
    const surtax: TaxRule = { ...city, id: "surtax", jurisdiction: "county", compoundOn: ["city", "county"],
      ratePpm: String(1000 + draw(90000)), taxableBaseCapMinor: String(500 + draw(8000)) };
    const revised = { ...surtax, ...retro, ratePpm: String(1 + draw(80000)) };
    const next = { ...surtax, effectiveFromMs: String(future), ratePpm: String(1 + draw(50000)) };
    const before = append([cliff, graduated, renewal, fallback, runnerUp, tied], [city, county, surtax, next]);
    const state = append([correction], [revised], before);
    const scale = [1, 2, 3, 10, 100, 1000][draw(6)]!;
    const boundary = (draw(2) ? first : second) * scale;
    const qty = [boundary - 1, boundary, boundary + 1, 1 + draw(40 * scale)][trial % 4]!;
    const meter: QuoteLine = { id: "z", dimensions: { ...graduated.dimensions, state: "NY" },
      qtyScale: String(scale), qty: String(qty), discountMinor: String(draw(50)) };
    const pack: QuoteLine = { ...meter, id: "a", dimensions: { sku: "pack", state: "NY", plan: "club" } };
    const lines = [
      meter, pack,
      { ...meter, id: "food", qty: String(1 + draw(40 * scale)), dimensions: { ...meter.dimensions, taxCategory: "food" } },
      { ...pack, id: "exempt", ...(draw(2) ? { exemptionCertRef: "cert" } : { exemptionRef: "cert" }) },
      { ...pack, id: "away", dimensions: { sku: "pack", state: "NJ" } },
    ];
    function verify(snapshot: typeof state, winner: RateRule, fees: TaxRule[]) {
      const prices = lines.map(l => price(l, l.dimensions.sku === "meter" ? winner : cliff, rounding));
      const bases: TaxLine[] = lines.map(({ qty: _q, qtyScale: _s, ...l }, i) => ({ ...l, baseMinor: prices[i]!.baseMinor }));
      const tax = { ...request, lines: bases };
      const expected = taxes(tax, [city, county, ...fees]);
      const quote = { ...expected, lines: expected.lines.map((l, i) => ({
        ...l, trace: { ...l.trace, price: prices[i]!.trace },
      })) };
      expect(ordered(kit.evaluateQuote({ state: snapshot, ...request, lines })), `quote seed ${seed}`).toEqual(ordered(quote));
      expect(ordered(kit.evaluateTax({ state: snapshot, ...tax })), `tax seed ${seed}`).toEqual(ordered(expected));
    }
    if (at < from) verify(state, graduated, [surtax]);
    else if (at < to) {
      verify(before, graduated, [surtax]);
      verify(state, correction, [revised]);
    } else if (at < future) verify(state, fallback, []);
    else verify(state, renewal, [next]);

    const conflict = { ...pack, dimensions: { ...pack.dimensions, plan: "promo" } };
    expect(() => kit.evaluateQuote({ ...request, state, lines: [meter, conflict] }), `tie seed ${seed}`)
      .toThrow(expect.objectContaining({ code: "AmbiguousRate" }));
  }
});

it("assigns a tied NYC cent by ASCII id before compounding, not by request order", () => {
  const county = { ...city, id: "county", jurisdiction: "county", ratePpm: "100000", compoundOn: ["city"] };
  const state = append([], [county, city]);
  const lines = ["a", "Z"].map(id => ({ id, baseMinor: "5", dimensions: { state: "NY" } }));
  for (const order of [lines, lines.toReversed()]) {
    const input: Tax = { tableId: table.id, asOfMs: "0", currency: "USD", rounding: "half_even",
      taxRounding: "document_aggregate", lines: order };
    expect(ordered(kit.evaluateTax({ ...input, state }))).toEqual(ordered(taxes(input, [city, county])));
  }
});

it("keeps exact base amounts beyond safe integers, applies fees once and refuses missing rates", () => {
  const common = { effectiveFromMs: "0", priority: 0 };
  const rules: RateRule[] = [
    { ...common, id: "share", dimensions: { sku: "share" }, price: { mode: "percent_bps", rateBps: "1000" } },
    { ...common, id: "fee", dimensions: { sku: "fee" }, price: { mode: "fixed_fee", feeMinor: "125" } },
    { ...common, id: "limit", dimensions: { sku: "limit" }, price: { mode: "min_max_clamp" }, minMinor: "50", maxMinor: "90" },
    { ...common, id: "unit", dimensions: { sku: "unit" }, price: { mode: "flat_unit", unitRateMinor: "3" } },
  ];
  const state = append(rules, []);
  const lines = rules.map(({ id, dimensions }) => ({ id, dimensions, qty: "7", qtyScale: "2",
    ...(id === "share" ? { baseMinor: "9007199254741005" } : id === "limit" ? { baseMinor: "20" } : {}) }));
  const request = { state, tableId: table.id, asOfMs: "0", currency: "USD", taxRounding: "per_line" as const };
  for (const rounding of modes) {
    const result = kit.evaluateQuote({ ...request, rounding, lines });
    expect(result.lines.map(l => ({ trace: l.trace.price, baseMinor: l.subtotalMinor })))
      .toEqual(lines.map((l, i) => price(l, rules[i]!, rounding)));
  }
  const missing = { ...lines[0]!, dimensions: { sku: "missing" } };
  expect(() => kit.evaluateQuote({ ...request, rounding: "floor", lines: [missing] }))
    .toThrow(expect.objectContaining({ code: "NoRate" }));
});
