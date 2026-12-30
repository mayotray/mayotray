import { canonical, compileBuild } from "@mayotray/host";
import { createReconcile } from "@mayotray/reconcile";
import { interchange } from "./interchange.mjs";

export const ctx = { clockMs: "1798761599999", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const day = 86400000;
const dec = Date.UTC(2026, 11, 1);
const check = (condition, label) => { if (!condition) throw Error(label); };
const input = state => ({ state, baseTx: state.tx, ctx });
const allocation = (itemId, amountMinor) => ({ itemId, amountMinor });
const pair = (id, left, right, n) => ({
  id, leftAllocations: [allocation(left, n)], rightAllocations: [allocation(right, n)], variances: [],
});
export const rules = [
  { id: "references", kind: "exact_ref_amount" },
  { id: "date", kind: "tolerance_1_to_1", maxDateWindowMs: String(3 * day), maxVarianceMinor: "2",
    varianceKind: "rounding", matchCounterparty: true },
  { id: "batch", kind: "subset_sum_1_to_n", maxGroupSize: 5, maxCandidates: 8, maxSteps: 1000,
    maxDateWindowMs: String(4 * day), maxVarianceMinor: "1500", varianceKind: "fee", matchCounterparty: true },
];

export function statement(kit) {
  const left = [], right = [];
  const row = (side, id, amountMinor, d, counterparty, ref) => ({
    side, id, amountMinor: String(amountMinor), dateMs: String(dec + d * day), currency: "USD", counterparty,
    ...(ref && { ref }),
  });
  for (let i = 0; i < 494; i++) {
    const amount = (i % 4 === 0 ? -1 : 1) * (1800 + (i * 7919) % 202400);
    const party = `party-${i % 89}`;
    left.push(row("left", `bank-${i}`, amount, i % 29 + 1, party, ` TX-${i} `));
    right.push(row("right", `gl-${i}`, amount, i % 29, party, `tx-${i}`));
  }
  left.push(row("left", "wire", 148500, 14, "customer"), row("left", "payout", 78123, 22, "processor"),
    row("left", "cash", 60000, 8, "debtor"), row("left", "ambiguous", 25000, 12, "buyer"),
    row("left", "jan03", -73281, 33, "supplier", "check-8"), row("left", "deposit", 3950, 18, "store"));
  [50000, 60000, 40000].forEach((n, i) => right.push(row("right", `wire-${i}`, n, 13, "customer")));
  [19000, 21000, 29400, 9500].forEach((n, i) => right.push(row("right", `batch-${i}`, n, 21, "processor")));
  right.push(row("right", "invoice", 100000, 5, "debtor"), row("right", "tie-a", 25000, 11, "buyer"),
    row("right", "tie-b", 25000, 13, "buyer"), row("right", "dec30", -73281, 29, "supplier", "CHECK-8"),
    row("right", "sale", 3949, 16, "store"));
  for (let i = 0; i < 34; i++) right.push(row("right", `pending-${i}`, -3100 - i * 75, 30, "vendor"));
  check(left.length === 500 && right.length === 540, "pool sizes");
  const statementEndMinor = String(left.filter(x => x.id !== "jan03").reduce((s, x) => s + BigInt(x.amountMinor), 500000n));
  const period = { cutoffMs: ctx.clockMs, statementStartMinor: "500000", statementEndMinor };
  const { state } = kit.apply({ ...input(kit.init({ ctx }).state), edits: [
    { op: "addItems", items: [...left, ...right] },
    { op: "clear", group: pair("partial", "cash", "invoice", "60000") },
  ] });
  return { state, period };
}

export function exercise(wasm) {
  const kit = createReconcile({ wasm: compileBuild(wasm) });
  const { state, period } = statement(kit);
  const matches = kit.proposeMatches({ state, rules });
  check(matches.proposals.length === 498, "unique proposals");
  check(canonical(matches.exceptions) === canonical([
    { code: "AmbiguousCandidate", competingIds: ["ambiguous", "tie-a", "tie-b"], ruleId: "date" },
  ]), "ambiguous tie");
  const auto = kit.autoMatch({ ...input(state), rules });
  check(canonical(auto.exceptions) === canonical(matches.exceptions), "exceptions");
  check(canonical(auto.state.events.slice(1).map(e => e.group)) === canonical(matches.proposals), "auto agreement");
  const unresolved = kit.closePeriod({ ...input(auto.state), ...period, leaveOpen: true });
  check(!unresolved.certificate.balanced && unresolved.certificate.exceptions[0].itemId === "ambiguous", "left open");
  const manual = kit.clear({ ...input(auto.state), group: pair("chosen", "ambiguous", "tie-a", "25000") });
  const undone = kit.unmatch({ ...input(manual.state), clearingId: "chosen" });
  check(canonical(undone.state.items) === canonical(auto.state.items), "exact reversal");
  const rematch = kit.clear({ ...input(undone.state), group: pair("corrected", "ambiguous", "tie-b", "25000") });
  const closed = kit.closePeriod({ ...input(rematch.state), ...period });
  const { certificate } = closed;
  check(certificate.balanced && certificate.inTransit.length === 37, "December statement");
  check(certificate.inTransit.find(x => x.itemId === "invoice")?.openAmountMinor === "40000", "partial application");
  check(certificate.inTransit.find(x => x.itemId === "dec30")?.openAmountMinor === "-73281", "in transit");
  check(certificate.varianceTotals.fee === "2277" && certificate.varianceTotals.rounding === "-1", "variance totals");
  const postings = kit.toLedgerPostings({ state: closed.state });
  check(postings.length === 3, "adjustments");
  for (const { lines } of postings) check(lines[0].side !== lines[1].side && lines[0].amount === lines[1].amount, "posting");
  const january = kit.closePeriod({ ...input(closed.state), cutoffMs: String(Date.UTC(2027, 0, 31)),
    statementStartMinor: period.statementEndMinor, statementEndMinor: String(BigInt(period.statementEndMinor) - 73281n) });
  check(!january.certificate.inTransit.some(x => x.itemId === "dec30"), "check cleared");
  kit.validate({ state: january.state });
  return { state: january.state, matches, postings };
}

export async function publish(wasm) {
  const kit = createReconcile({ wasm });
  const row = (side, id, amountMinor) => ({ side, id, amountMinor, dateMs: "1", currency: "USD" });
  const net = kit.apply({ ...input(kit.init({ ctx }).state), edits: [
    { op: "addItems", items: [
      row("left", "deposit", "10000"), row("left", "nsf", "-10000"), row("left", "wire", "15000"),
      row("right", "A", "10000"), row("right", "B", "8000"), row("right", "CM", "-3000"),
    ] },
    { op: "clear", group: { id: "return", leftAllocations: [allocation("deposit", "10000"), allocation("nsf", "-10000")],
      sameSideCancellation: true, rightAllocations: [], variances: [] } },
    { op: "autoMatch", rules: [{ id: "net", kind: "subset_sum_1_to_n", allowMixedSign: true }] },
  ] });
  check(net.state.items.every(x => x.openAmountMinor === "0") && !kit.toLedgerPostings({ state: net.state }).length, "signed clearing");
  const bytes = new TextEncoder().encode(canonical({ ...exercise(wasm), net, statements: interchange(kit, ctx) }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
