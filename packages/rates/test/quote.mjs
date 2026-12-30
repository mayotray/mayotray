import { canonical } from "@mayotray/host";
import { createRates } from "@mayotray/rates";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const dimensions = { role: "standard", zone: "east" };
const tiers = [
  { upToQty: "100", unitRateMinor: "1000" },
  { upToQty: "500", unitRateMinor: "800" },
  { unitRateMinor: "600" },
];
const rule = { dimensions, priority: 10, effectiveFromMs: "0", metadata: { source: "contract", edition: "2" } };
const tax = { dimensions: { zone: "east" }, effectiveFromMs: "0" };
const table = {
  id: "services", currency: "USD",
  rules: [
    { ...rule, id: "usage", price: { mode: "graduated_tiers", tiers } },
    { ...rule, id: "volume", dimensions: { ...dimensions, item: "bulk" }, price: { mode: "cliff_tiers", tiers } },
  ],
  taxRules: [
    { ...tax, id: "city", jurisdiction: "city", ratePpm: "88750", exemptCategories: ["relief"] },
    { ...tax, id: "county", jurisdiction: "county", ratePpm: "12000", taxableBaseCapMinor: "150000" },
    { ...tax, id: "local", jurisdiction: "local", ratePpm: "2500", compoundOn: ["city", "county"] },
  ],
};

export function commercial(kit, size = 500) {
  const { state } = kit.append({ ...kit.init({ ctx }), ctx, baseTx: "0", table });
  const lines = Array.from({ length: size }, (_, i) => ({
    id: `line-${i}`, qty: String(50001 + i * 37), qtyScale: "100", discountMinor: String(i),
    dimensions: { ...dimensions, item: i % 4 ? "usage" : "bulk", taxCategory: i % 9 ? "general" : "relief" },
    ...(i % 17 === 1 ? { exemptionCertRef: `certificate-${i}` } : {}),
  }));
  return { state, tableId: table.id, currency: "USD", asOfMs: "100", rounding: "half_even",
    taxRounding: "document_aggregate", lines };
}

export async function publish(wasm) {
  const kit = createRates({ wasm });
  const input = commercial(kit, 20);
  const result = kit.evaluateQuote(input);
  const lines = input.lines.map(({ qty: _q, qtyScale: _s, ...line }, i) =>
    ({ ...line, baseMinor: result.lines[i].subtotalMinor }));
  const assessment = kit.evaluateTax({ ...input, lines });
  if (canonical(assessment.trace) !== canonical(result.trace) || result.totalMinor !== assessment.totalMinor ||
      result.lines[1].taxMinor !== "0" || result.lines[2].trace.price.slices.length !== 3) throw Error("Quote mismatch");
  const vat = { ...tax, id: "vat", jurisdiction: "GB", ratePpm: "200000" };
  const { state } = kit.append({ ...kit.init({ ctx }), ctx, baseTx: "0", table: {
    ...table, selectionPrecedence: "priority_first", taxRules: [vat], rules: [
      ...table.rules, { ...rule, id: "contract", dimensions: {}, priority: 100, price: { mode: "flat_unit", unitRateMinor: "999" } },
    ],
  } });
  const reversal = kit.evaluateQuote({ ...input, state, taxInclusive: true,
    lines: [{ id: "credit", dimensions, qty: "-1", qtyScale: "1" }] });
  if (reversal.netMinor !== "-833" || reversal.taxMinor !== "-166" || reversal.totalMinor !== "-999") throw Error("VAT mismatch");
  const bytes = new TextEncoder().encode(canonical({ input, result, assessment, reversal }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
