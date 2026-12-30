import { canonical, compileBuild } from "@mayotray/host";
import { createAllocations } from "@mayotray/allocations";

export const ctx = { clockMs: "1798761599999", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const input = state => ({ state, baseTx: state.tx, ctx });
export const period = (periodId, start, end) => ({ periodId, startMs: String(start), endMs: String(end) });
export const months = n => Array.from({ length: n }, (_, i) => period(`m${i + 1}`, Date.UTC(2026, i), Date.UTC(2026, i + 1)));
export const sum = rows => rows.reduce((total, row) => total + BigInt(row.amountMinor), 0n);
const check = (ok, label) => { if (!ok) throw Error(label); };
const remainderPolicy = "largest_remainder";
const service = {
  scheduleId: "subscription", currency: "USD", metadata: { product: "annual", contract: "new" },
  plan: { method: "exact_day_proration", targetTotalMinor: "120001", remainderPolicy,
    serviceStartMs: String(Date.UTC(2026, 0, 16, 12)), serviceEndMs: String(Date.UTC(2027, 0)) },
  periods: months(12),
};
export const examples = [
  service,
  {
    scheduleId: "equipment", currency: "USD", periods: months(60),
    plan: { method: "depreciation", remainderPolicy, depreciation: { formula: "double_declining_balance",
      costMinor: "5000003", salvageMinor: "105001", switchToStraightLine: true } },
  },
  {
    scheduleId: "mortgage", currency: "USD", periods: months(360),
    plan: { method: "amortization", loan: { principalMinor: "30000000", rate: { numerator: "1", denominator: "240" } } },
  },
  {
    scheduleId: "freight", currency: "USD",
    periods: Array.from({ length: 1000 }, (_, i) => ({ ...period(`line-${i}`, 0, 1), weight: String(i * 7919 % 123457) })),
    plan: { method: "weighted_split", targetTotalMinor: "9007199254740997", remainderPolicy },
  },
];

export function subscription(kit) {
  const { scheduleId, plan, periods } = service;
  const read = state => kit.getSchedule({ state, scheduleId });
  const post = periodId => ({ op: "markPosted", scheduleId, periodId });
  const created = kit.createSchedule({ ...input(kit.init({ ctx }).state), ...service }).state;
  const original = read(created);
  const june15 = String(Date.UTC(2026, 5, 15, 12));
  const split = kit.apply({ ...input(created), edits: [
    ...periods.slice(0, 5).map(p => post(p.periodId)),
    { op: "modifySchedule", scheduleId, plan, periods: [
      period("first-half", periods[5].startMs, june15), period("upgrade", june15, periods[5].endMs), ...periods.slice(6),
    ] },
    post("first-half"),
  ] }).state;
  const locked = read(split).periods.slice(0, 6);
  const upgraded = kit.modifySchedule({ ...input(split), scheduleId,
    plan: { ...plan, serviceStartMs: june15, targetTotalMinor: "168907" },
    periods: [period("upgrade", june15, periods[5].endMs), ...periods.slice(6)] }).state;
  const revised = read(upgraded);
  check(canonical(locked) === canonical(revised.periods.slice(0, 6)), "upgrade changed posted history");
  const posted = kit.apply({ ...input(upgraded), edits: [post("upgrade"), post("m7"), post("m8")] }).state;
  const canceled = kit.terminateEarly({ ...input(posted), scheduleId, targetTotalMinor: "95123",
    catchUpPeriod: period("settlement", Date.UTC(2026, 8), Date.UTC(2026, 8, 9)) }).state;
  const final = read(canceled);
  check(final.terminated && final.periods.length === 10 && sum(final.periods) === 95123n, "cancellation");
  check(canonical(final.periods.slice(0, 9)) === canonical(read(posted).periods.slice(0, 9)), "cancellation changed posted history");
  const postings = kit.toLedgerPostings({ state: canceled, scheduleId, periodId: "settlement" });
  return { original, locked, revised, final, postings, canceled };
}

export function exercise(wasm) {
  const kit = createAllocations({ wasm: compileBuild(wasm) });
  const contract = subscription(kit);
  const schedules = examples.slice(1).map(example => {
    const { state } = kit.createSchedule({ ...input(kit.init({ ctx }).state), ...example });
    const result = kit.getSchedule({ state, scheduleId: example.scheduleId });
    check(sum(result.periods) === BigInt(result.targetTotalMinor), example.scheduleId);
    return result;
  });
  check(5000003n - sum(schedules[0].periods) === 105001n, "salvage");
  check(schedules[1].periods.at(-1).endingBalanceMinor === "0" && sum(schedules[1].periods) === 30000000n, "payoff");
  check(sum(schedules[2].periods) === 9007199254740997n, "freight");
  return { contract, schedules };
}

export async function publish(wasm) {
  const bytes = new TextEncoder().encode(canonical(exercise(wasm)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
