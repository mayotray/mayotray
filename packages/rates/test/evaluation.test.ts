import { expect, it } from "vitest";
import { canonical } from "@mayotray/host";
import { createRates, fromRows, toRows, type RateRule, type RateTable, type TaxRule } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

const kit = createRates({ wasm: loadRatesWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const table = { id: "retail", currency: "GBP" };
const terms = { tableId: table.id, currency: table.currency, asOfMs: "100", rounding: "half_up", taxRounding: "per_line" } as const;
const base = { dimensions: {}, effectiveFromMs: "0" };
const vat: TaxRule = { ...base, id: "vat", jurisdiction: "GB", ratePpm: "200000" };
const price: RateRule = { ...base, id: "item", priority: 0, price: { mode: "flat_unit", unitRateMinor: "999" } };
const line = { id: "a", dimensions: {}, qty: "1", qtyScale: "1" };
const catalog = (taxRules: TaxRule[], rules: RateRule[] = [price], options: Partial<RateTable> = {}) =>
  kit.append({ ...kit.init({ ctx }), ctx, baseTx: "0", table: { ...table, rules, taxRules, ...options } }).state;

it("checks quote and assessment totals after all debits, credits and discounts", () => {
  const state = catalog([], [{ ...price, price: { mode: "flat_unit", unitRateMinor: "1" } }]);
  const max = (1n << 63n) - 1n;
  for (const sign of [1n, -1n]) {
    const edge = sign * max;
    const step = sign === 1n ? 1n : -2n;
    for (const amounts of [[edge, step, -step], [edge, -step, step]]) {
      const lines = amounts.map((n, i) => ({ ...line, id: `l${i}`, qty: String(n), baseMinor: String(n) }));
      for (const evaluate of [kit.evaluateTax, kit.evaluateQuote]) {
        expect(evaluate({ ...terms, state, lines })).toMatchObject({ subtotalMinor: String(edge), totalMinor: String(edge) });
        const discounted = lines.map(l => ({ ...l, discountMinor: l.baseMinor }));
        expect(evaluate({ ...terms, state, lines: discounted })).toMatchObject({ discountMinor: String(edge), totalMinor: "0" });
      }
    }
  }
});

it.each(["per_line", "document_aggregate"] as const)("nets mixed-sign taxes by rule, jurisdiction and document (%s)", taxRounding => {
  const third = ((1n << 63n) - 1n) / 3n;
  const amounts = [third, third, -third, -third];
  const lines = amounts.map((n, i) => ({ id: `l${i}`, dimensions: { zone: String(i) }, baseMinor: String(n) }));
  const rule = { ...vat, ratePpm: "2000000" };
  for (const rules of [[rule], lines.map(({ id, dimensions }) => ({ ...rule, id, dimensions }))]) {
    const state = catalog(rules);
    for (const order of [lines, lines.toReversed()]) {
      const quote = kit.evaluateTax({ ...terms, state, taxRounding, lines: order });
      expect(quote).toMatchObject({ totalMinor: "0", taxMinor: "0", jurisdictions: [{ jurisdiction: "GB", taxMinor: "0" }] });
      expect(quote.trace.taxes.map(t => t.taxMinor)).toEqual(rules.length === 1 ? ["0"] : amounts.map(n => String(n * 2n)));
    }
    expect(() => kit.evaluateTax({ ...terms, state, taxRounding, lines: lines.slice(0, 2) })).toThrow("Overflow");
  }
});

it.each(["half_even", "half_up", "ceil", "floor"] as const)("extracts exact VAT in %s, including discounted and signed gross prices", rounding => {
  const state = catalog([vat]);
  const input = { ...terms, state, rounding, taxInclusive: true };
  const tax = rounding === "half_even" || rounding === "floor" ? 166n : 167n;
  for (const sign of [1n, -1n]) {
    const total = sign * 999n;
    const expected = { totalMinor: String(total), taxMinor: String(sign * tax), netMinor: String(total - sign * tax) };
    const quote = kit.evaluateQuote({ ...input, lines: [{ ...line, qty: String(sign) }] });
    expect(quote).toMatchObject(expected);
    expect(quote.lines[0]).toMatchObject({ ...expected, subtotalMinor: expected.netMinor });
    const assessment = kit.evaluateTax({ ...input, lines: [
      { id: "a", dimensions: {}, baseMinor: String(sign * 1009n), discountMinor: String(sign * 10n) },
    ] });
    expect(assessment).toMatchObject(expected);
    expect(assessment.lines[0]!.trace.taxes[0]).toMatchObject({
      denominator: "1200000", taxableBaseMinor: expected.netMinor, remainder: String(sign * 600000n),
    });
  }
  const lines = Array.from({ length: 1024 }, (_, i) => ({ id: `L${i}`, dimensions: {}, baseMinor: String((i + 1) * 997) }));
  const result = kit.evaluateTax({ ...input, lines });
  const expected = lines.map(({ baseMinor }) => {
    const gross = BigInt(baseMinor);
    const q = gross / 6n, r = gross % 6n;
    const up = rounding === "ceil" ? r > 0n : rounding === "floor" ? false :
      r > 3n || (r === 3n && (rounding === "half_up" || q % 2n === 1n));
    return String(q + BigInt(up));
  });
  expect(result.lines.map(x => x.taxMinor)).toEqual(expected);
  expect(result.lines.map(x => x.totalMinor)).toEqual(lines.map(x => x.baseMinor));
});

it("sums inclusive parallel taxes with distinct denominators, exemptions and one rounding per rule", () => {
  const state = catalog([vat, { ...vat, id: "local", ratePpm: "50000", exemptCategories: ["food"] }]);
  const lines = [
    { id: "b", dimensions: {}, baseMinor: "999" },
    { id: "a", dimensions: { taxCategory: "food" }, baseMinor: "999" },
    { id: "c", dimensions: {}, baseMinor: "999", exemptionCertRef: "export" },
  ];
  const input = { ...terms, state, taxInclusive: true, taxRounding: "document_aggregate", lines } as const;
  const result = kit.evaluateTax(input);
  expect(result.trace.taxes.map(x => x.taxMinor)).toEqual(["40", "326"]);
  expect(result.lines.map(x => x.taxMinor)).toEqual(["200", "166", "0"]);
  expect(result).toMatchObject({ subtotalMinor: "2631", netMinor: "2631", totalMinor: "2997", taxMinor: "366" });
  expect(kit.evaluateTax({ ...input, lines: lines.map(x => ({ ...x, baseMinor: "-999" })) }).lines.map(x => x.taxMinor))
    .toEqual(["-200", "-166", "0"]);
  for (const extra of [{ compoundOn: ["vat"] }, { taxableBaseCapMinor: "500" }, { taxableBaseFloorMinor: "10" }]) {
    const state = catalog([vat, { ...vat, id: "local", ...extra }]);
    expect(() => kit.evaluateTax({ ...input, state })).toThrow(expect.objectContaining({
      code: "InvalidRule", details: { tableId: table.id, ruleId: "local", lineId: "b" },
    }));
  }
});

it("reverses bracket slices, clamps, discounts and allocated compound taxes for full credits", () => {
  const tiers = [{ upToQty: "100", unitRateMinor: "1000" }, { unitRateMinor: "800" }];
  const rules: RateRule[] = [
    { ...price, price: { mode: "graduated_tiers", tiers } },
    { ...price, price: { mode: "cliff_tiers", tiers } },
    { ...price, price: { mode: "fixed_fee", feeMinor: "333" } },
    { ...price, price: { mode: "percent_bps", rateBps: "250" } },
    { ...price, price: { mode: "min_max_clamp" }, maxMinor: "333" },
  ];
  const taxes = [{ ...vat, ratePpm: "50000" }, { ...vat, id: "local", ratePpm: "7777", compoundOn: ["vat"] }];
  for (const rule of rules) {
    const state = catalog(taxes, [rule]);
    for (const rounding of ["half_even", "half_up", "floor", "ceil"] as const) {
      for (const taxRounding of ["per_line", "document_aggregate"] as const) {
        const read = (sign: bigint) => kit.evaluateQuote({ ...terms, state, rounding, taxRounding,
          lines: ["c", "b", "a"].map(id => ({ ...line, id, qty: String(sign * 150n),
            baseMinor: String(sign * 13331n), discountMinor: String(sign * 3n) })) });
        const debit = read(1n), credit = read(-1n);
        expect(BigInt(credit.totalMinor)).toBe(-BigInt(debit.totalMinor));
        expect(credit.lines.map(l => l.trace.taxes.map(t => BigInt(t.taxMinor))))
          .toEqual(debit.lines.map(l => l.trace.taxes.map(t => -BigInt(t.taxMinor))));
        if (rule.price.mode === "graduated_tiers") {
          expect(credit.lines[0]!.trace.price!.slices.map(s => s.qty)).toEqual(["-100", "-50"]);
          expect(credit.lines[0]!.subtotalMinor).toBe("-140000");
        }
      }
    }
  }
});

it("nets signed document residues before allocating, including negative ties", () => {
  const state = catalog([{ ...vat, ratePpm: "50000" }]);
  const read = (amounts: number[]) => kit.evaluateTax({ ...terms, state, taxRounding: "document_aggregate",
    lines: amounts.map((n, i) => ({ id: `L${i}`, baseMinor: String(n), dimensions: {} })) });
  expect(read([-333, -333, -333]).lines.map(x => x.taxMinor)).toEqual(["-17", "-17", "-16"]);
  expect(read([333, -333]).taxMinor).toBe("0");
  expect(read([333, -21]).taxMinor).toBe("16");
  expect(read([-333, 21]).taxMinor).toBe("-16");
  expect(read([333, -332]).taxMinor).toBe("0");
});

it("indexes rare dimensions without changing precedence, wildcard fallback, tie detection or retained table policy", () => {
  const list = { ...price, dimensions: { sku: "X", region: "US" } };
  const contract: RateRule = { ...price, dimensions: { customer: "ACME" }, id: "contract", priority: 1000000,
    price: { mode: "flat_unit", unitRateMinor: "700" } };
  const rules = [list, contract, { ...price, id: "fallback" }, ...Array.from({ length: 50 }, (_, i) =>
    ({ ...price, id: `r${i}`, dimensions: { region: "US", sku: `SKU-${i}` } }))];
  const lines = [{ ...line, dimensions: { ...list.dimensions, ...contract.dimensions } }, { ...line, id: "b" }];
  const ordinary = catalog([], rules);
  expect(kit.evaluateQuote({ ...terms, state: ordinary, lines }).lines[0]!.subtotalMinor).toBe("999");
  const state = catalog([], rules, { selectionPrecedence: "priority_first" });
  expect(fromRows(toRows(state).toReversed())).toEqual(state);
  const input = { ...terms, state, lines };
  expect(kit.evaluateQuote(input).lines.map(l => l.trace.price!.id)).toEqual(["contract", "fallback"]);
  expect(kit.evaluateQuote({ ...input, selectionPrecedence: "specificity_first" }).lines[0]!.subtotalMinor).toBe("999");
  expect(kit.evaluateQuote({ ...input, state: ordinary, selectionPrecedence: "priority_first" }).lines[0]!.subtotalMinor).toBe("700");
  const ambiguous = catalog([], [...rules, { ...list, id: "second" }]);
  expect(() => kit.evaluateQuote({ ...input, state: ambiguous })).toThrow(expect.objectContaining({
    code: "AmbiguousRate", details: { tableId: table.id, lineId: "a", ruleId: "item" },
  }));
  expect(() => kit.append({ ctx, state, baseTx: state.tx, table: { ...table, taxRules: [vat], rules: [],
    selectionPrecedence: "specificity_first" } })).toThrow("InvalidRule");
});

it("applies per-item Florida caps and Tennessee bands to positive and negative assessed amounts", () => {
  const county: TaxRule = { ...vat, ratePpm: "15000", taxableBaseCapMinor: "500000", taxableBaseCapScope: "unit" };
  const state = catalog([county], [{ ...price, price: { mode: "flat_unit", unitRateMinor: "800000" } }]);
  for (const sign of [1n, -1n]) {
    const input = { ...terms, state };
    const quote = kit.evaluateQuote({ ...input, lines: [{ ...line, qty: String(sign * 30n), qtyScale: "10" }] });
    const assessment = kit.evaluateTax({ ...input, lines: [{ ...line, qty: String(sign * 3n), baseMinor: String(sign * 2400000n) }] });
    expect(quote.taxMinor).toBe(String(sign * 22500n));
    expect(assessment.taxMinor).toBe(quote.taxMinor);
    expect(quote.lines[0]!.trace.taxes[0]!.taxableBaseMinor).toBe(String(sign * 1500000n));
  }
  const baseMinor = "2400000";
  const taxLine = { id: "a", dimensions: {}, baseMinor };
  const perLine = catalog([{ ...county, taxableBaseCapScope: "line" }]);
  expect(kit.evaluateTax({ ...terms, state: perLine, lines: [taxLine] }).taxMinor).toBe("7500");
  for (const patch of [{}, { qty: "0" }, { qty: "3", qtyScale: "2" }]) {
    expect(() => kit.evaluateTax({ ...terms, state, lines: [{ ...taxLine, ...patch }] })).toThrow("InvalidLine");
  }
  const band = catalog([{ ...vat, ratePpm: "27500", taxableBaseFloorMinor: "160000", taxableBaseCapMinor: "320000" }]);
  expect(kit.evaluateTax({ ...terms, state: band, lines: ["150000", "160000", "240000", "500000", "-500000"]
    .map((baseMinor, i) => ({ ...taxLine, id: `L${i}`, baseMinor })) }).lines.map(x => x.taxMinor))
    .toEqual(["0", "0", "2200", "4400", "-4400"]);
  expect(() => catalog([{ ...county, taxableBaseFloorMinor: "500001" }])).toThrow("InvalidRule");
  expect(() => kit.evaluateTax({ ...terms, state, lines: [{ ...taxLine, qty: "9223372036854775807" }] })).toThrow("Overflow");
  expect(() => kit.evaluateQuote({ ...terms, state, lines: [{ ...line, qty: "-9223372036854775808" }] })).toThrow("Overflow");
});

it("identifies a dependency gap before commit and the precise mismatching line at evaluation", () => {
  const local = { ...vat, id: "local", compoundOn: ["vat"] };
  const first = { ...vat, effectiveToMs: "1000" };
  expect(() => catalog([first, local, { ...vat, effectiveFromMs: "2000" }])).toThrow(expect.objectContaining({
    code: "MissingDependency", details: { asOfMs: "1000", tableId: table.id, ruleId: "local", dependencyId: "vat" },
  }));
  const state = catalog([first, local, { ...vat, effectiveFromMs: "1000", dimensions: { kind: "goods" } }]);
  const before = canonical(state);
  const lines = ["goods", "service"].map(kind => ({ ...line, id: kind, dimensions: { kind } }));
  expect(() => kit.evaluateQuote({ ...terms, state, asOfMs: "1000", lines })).toThrow(expect.objectContaining({
    code: "MissingDependency", details: { tableId: table.id, lineId: "service", ruleId: "local", dependencyId: "vat" },
  }));
  expect(canonical(state)).toBe(before);
});
