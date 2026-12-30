import { expect, it } from "vitest";
import { canonical } from "@mayotray/host";
import { createAllocations, fromRows, toRows } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { ctx, input, months, period, sum } from "./statement.mjs";

const kit = createAllocations({ wasm: loadAllocationsWasm() });
const empty = kit.init({ ctx }).state;
const scheduleId = "contract";
const remainderPolicy = "largest_remainder";
const plan = { method: "even_periods", remainderPolicy, targetTotalMinor: "10000003" };
const split = { ...plan, method: "weighted_split", targetTotalMinor: "-98765432" };
const service = { ...plan, method: "exact_day_proration", serviceStartMs: months(1)[0].startMs,
  serviceEndMs: months(12).at(-1).endMs };
const asset = (fields = {}) => ({ method: "depreciation", remainderPolicy, depreciation: {
  formula: "double_declining_balance", costMinor: "10000000", salvageMinor: "0", ...fields,
} });
const loan = (fields = {}) => ({ method: "amortization", loan: {
  principalMinor: "2400000", rate: { partsPerHundredMillion: "1000000" }, ...fields,
} });
const create = (plan, periods, id = scheduleId) => ({ op: "createSchedule", scheduleId: id, plan, periods, currency: "USD" });
const post = ({ periodId }, id = scheduleId) => ({ op: "markPosted", scheduleId: id, periodId });
const modify = (plan, periods) => ({ op: "modifySchedule", scheduleId, plan, periods });
const apply = (state, ...edits) => kit.apply({ ...input(state), edits });
const start = (plan, periods, posted = 0) =>
  apply(empty, create(plan, periods), ...periods.slice(0, posted).map(p => post(p))).state;
const rows = (state, id = scheduleId) => kit.getSchedule({ state, scheduleId: id }).periods;
const refuse = (fn, code, details = {}) =>
  expect(fn).toThrow(expect.objectContaining({ code, details: expect.objectContaining(details) }));
const bound = (fn, reason, limit) => refuse(fn, "LimitExceeded", { reason, limit, observed: limit + 1 });

const weighted = months(10).map((p, i) => ({ ...p, weight: String(i ** 2 + 1) }));
const freight = n => Array.from({ length: n }, (_, i) => ({ ...period(`sku-${i}`, 0, 1), weight: String(i % 97) }));
for (const [name, terms, periods] of [
  ["even periods", plan, weighted],
  ["exact overlap", service, weighted],
  ["calendar days", { ...service, weightMode: "period_weight" }, weighted],
  ["weighted credit with coincident intervals", split, freight(10)],
  ...["straight_line", "sum_of_years_digits", "units_of_production", "double_declining_balance"]
    .map(formula => [formula, asset({ formula }), weighted]),
  ["annual DDB on monthly books", asset({ periodsPerRateStep: 12, switchToStraightLine: true }), months(60)],
  ["amortization", loan({ principalMinor: "1001" }), weighted],
]) {
  it(`retains every posted and open row on an identical ${name} revision`, () => {
    const state = start(terms, periods, 2);
    const result = apply(state, modify(terms, periods.slice(2)));
    expect(rows(result.state)).toEqual(rows(state));
    expect(result.diff.recomputedDependents).toEqual([]);
    expect(result.state.schedules).toEqual(state.schedules);
    expect(rows(apply(result.state, post(periods[2])).state)[2].posted).toBe(true);
  });
}

it("pins useful life for a salvage estimate, impairment and switch; rebases only explicitly", () => {
  const years = Array.from({ length: 10 }, (_, i) => period(`y${i + 1}`, Date.UTC(2026 + i, 0), Date.UTC(2027 + i, 0)));
  const state = start(asset(), years, 2);
  for (const [fields, expected] of [
    [{}, "1280000"], [{ salvageMinor: "500000" }, "1280000"], [{ costMinor: "8600000" }, "1000000"],
    [{ usefulPeriods: 8 }, "1600000"],
  ]) {
    const next = apply(state, modify(asset(fields), years.slice(2))).state;
    expect(rows(next)[2].amountMinor).toBe(expected);
    expect(rows(next).slice(0, 2)).toEqual(rows(state).slice(0, 2));
    expect(fromRows(toRows(next))).toEqual(next);
  }
  const reset = apply(state, modify(asset({ usefulPeriods: 8 }), years.slice(2)), post(years[2])).state;
  const revised = apply(reset, modify(asset({ salvageMinor: "100" }), years.slice(3))).state;
  expect(rows(revised)[3].amountMinor).toBe("1200000");
  const switched = apply(state, modify(asset({ switchToStraightLine: true }), years.slice(2))).state;
  expect(rows(switched)).toEqual(rows(start(asset({ switchToStraightLine: true }), years, 2)));
  const monthly = rows(start(asset({ costMinor: "6000000", periodsPerRateStep: 12, switchToStraightLine: true }), months(60)));
  expect(Array.from({ length: 5 }, (_, i) => sum(monthly.slice(i * 12, i * 12 + 12))))
    .toEqual([2400000n, 1440000n, 864000n, 648000n, 648000n]);
  for (const fields of [{ usefulPeriods: 0 }, { periodsPerRateStep: 3 }, { periodsPerRateStep: 0 }]) {
    refuse(() => start(asset(fields), years), "InvalidPlan");
  }
});

it("uses caller-counted service days across 23/25-hour days and a partial leap day", () => {
  const boundaries = Array.from({ length: 13 }, (_, i) => Date.UTC(2026, i, 1, i >= 3 && i <= 10 ? 5 : 6));
  const dates = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].map((days, i) =>
    ({ ...period(`m${i + 1}`, boundaries[i], boundaries[i + 1]), weight: String(days) }));
  const terms = { ...service, targetTotalMinor: "12000000", serviceStartMs: dates[0].startMs, serviceEndMs: dates.at(-1).endMs };
  const shares = weightMode => rows(start({ ...terms, weightMode }, dates));
  expect([2, 10].map(i => shares("ms")[i].amountMinor)).toEqual(["1017808", "987671"]);
  const days = shares("period_weight");
  expect([days[2].amountMinor, days[10].amountMinor]).toEqual(["1019178", "986301"]);
  expect(sum(days)).toBe(12000000n);
  const leap = { ...service, weightMode: "period_weight", targetTotalMinor: "1200000",
    serviceStartMs: String(Date.UTC(2028, 1, 29, 14, 30)), serviceEndMs: String(Date.UTC(2029, 1, 28, 14, 30)) };
  const feb = period("feb", Date.UTC(2028, 1), Date.UTC(2028, 2));
  const rest = [31, 30, 31, 30, 31, 31, 30, 31, 30, 31, 31, 27].map((days, i) => ({
    ...period(`month-${i}`, Date.UTC(2028, i + 2), Date.UTC(2028, i + 3)), weight: String(days),
  }));
  expect(rows(start(leap, [{ ...feb, weight: "1" }, ...rest]))[0].amountMinor).toBe("3287");
  refuse(() => start(leap, [feb, ...rest]), "InvalidWeight");
  refuse(() => start(leap, [{ ...months(1)[0], weight: "10" }, ...rest]), "InvalidWeight");
  refuse(() => start({ ...plan, weightMode: "ms" }, dates), "InvalidPlan");
});

it("guards the earned stub and the declared reprice boundary", () => {
  const periods = months(12);
  const state = start(service, periods, 4);
  const mid = String(Date.UTC(2026, 4, 15));
  const reprice = { ...service, targetTotalMinor: "16000000" };
  refuse(() => apply(state, { ...modify(reprice, periods.slice(4)), effectiveMs: mid }), "InvalidPeriod");
  const future = [{ ...periods[4], startMs: mid }, ...periods.slice(5)];
  refuse(() => apply(state, modify({ ...reprice, serviceStartMs: mid }, future)), "InvalidPeriod");
  const stub = period("stub", periods[4].startMs, mid);
  const result = apply(state, modify(service, [stub, ...future]), post(stub),
    { ...modify({ ...reprice, serviceStartMs: mid }, future), effectiveMs: mid });
  expect(rows(result.state)[4]).toMatchObject({ ...stub, posted: true });
});

it("settles interest separately from principal, including a partial or same-day payoff", () => {
  const periods = months(24);
  const state = start(loan(), periods, 12);
  const catchUpPeriod = period("payoff", Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 11));
  const settle = fields => kit.terminateEarly({ ...input(state), scheduleId, targetTotalMinor: "2400000", catchUpPeriod, ...fields }).state;
  expect(rows(settle({})).at(-1).interestMinor).toBe("12716");
  expect(rows(settle({ accruedInterestMinor: "0" })).at(-1).interestMinor).toBe("0");
  const partial = settle({ catchUpPeriod: { ...catchUpPeriod, periodRate: { numerator: "10", denominator: "3100" } } });
  expect(rows(partial).at(-1)).toMatchObject({ principalMinor: "1271561", interestMinor: "4102", endingBalanceMinor: "0" });
  const closed = apply(settle({ accruedInterestMinor: "4102" }), post(catchUpPeriod)).state;
  expect(rows(fromRows(toRows(closed))).at(-1)).toMatchObject({ interestMinor: "4102", posted: true });
  expect(kit.toLedgerPostings({ state: closed, scheduleId, periodId: "payoff" }).map(p => p.lines[0].amount))
    .toEqual(["1271561", "4102"]);
  refuse(() => settle({ accruedInterestMinor: "-1" }), "InvalidPayment");
  refuse(() => settle({ accruedInterestMinor: "0", catchUpPeriod: { ...catchUpPeriod, periodRate: loan().loan.rate } }), "InvalidPayment");
  refuse(() => settle({ accruedInterestMinor: "9223372036854775807" }), "Overflow");
  refuse(() => settle({ targetTotalMinor: "2300000" }), "InvalidPlan");
  const adjusted = settle({ targetTotalMinor: "2300000", forgivenPrincipalMinor: "100000" });
  expect(rows(adjusted).at(-1)).toMatchObject({ principalMinor: "1171561", forgivenPrincipalMinor: "100000" });
  expect(kit.toLedgerPostings({ state: adjusted, scheduleId, periodId: "payoff" }).map(p => p.component))
    .toEqual(["principal", "interest", "forgiveness"]);
});

it("supports Actual/360, monthly resets, irregular cash and fixed final cash without rewriting posted amounts", () => {
  const actual = months(12).map((p, i) => {
    const days = (BigInt(p.endMs) - BigInt(p.startMs)) / 86400000n;
    const interest = (100000000n * days * 6n + 18000n) / 36000n;
    return { ...p, periodRate: { numerator: String(days * 6n), denominator: "36000" },
      scheduledPaymentMinor: String(interest + (i === 11 ? 100000000n : 0n)) };
  });
  const terms = loan({ principalMinor: "100000000", paymentMinor: "500000" });
  const table = rows(start(terms, actual));
  expect(table.slice(0, 3).map(p => p.interestMinor)).toEqual(["516667", "466667", "516667"]);
  expect(table.at(-1).principalMinor).toBe("100000000");
  const floating = months(120).map((p, i) => ({ ...p, periodRate: { partsPerHundredMillion: String(500000 + i % 7 * 1000) } }));
  const state = start(loan({ principalMinor: "100000000", paymentMinor: "1000000" }), floating);
  expect(state.schedules[0].revisions).toHaveLength(1);
  let balance = 100000000n;
  for (const [i, p] of rows(state).entries()) {
    const interest = (balance * BigInt(floating[i].periodRate.partsPerHundredMillion) + 50000000n) / 100000000n;
    expect(p.interestMinor).toBe(String(interest));
    balance -= i === 119 ? balance : 1000000n - interest;
    expect(p.endingBalanceMinor).toBe(String(balance));
  }
  const irregular = months(24);
  irregular[4].scheduledPaymentMinor = "612976";
  const extra = rows(start(loan(), irregular));
  expect(extra[4]).toMatchObject({ principalMinor: "592589", interestMinor: "20387", endingBalanceMinor: "1446133" });
  expect(extra.find(p => p.endingBalanceMinor === "0").periodId).toBe("m19");
  const lease = loan({ principalMinor: "12625498", rate: { numerator: "7", denominator: "1200" },
    paymentMinor: "250000", fixedFinalPayment: true });
  expect(rows(start(lease, months(60))).at(-1)).toMatchObject({ principalMinor: "248547", interestMinor: "1453" });
  const posted = start(loan(), months(24), 4);
  const draw = loan({ principalMinor: "2600000" });
  refuse(() => apply(posted, modify(draw, months(24).slice(4))), "InvalidPlan");
  draw.loan.remeasurePrincipal = true;
  const after = apply(posted, modify(draw, months(24).slice(4))).state;
  expect(rows(after).slice(0, 4)).toEqual(rows(posted).slice(0, 4));
  expect(rows(after)[4].interestMinor).toBe("22387");
  expect(sum(rows(after))).toBe(2600000n);
});

it("refuses ambiguous rate scales, non-loan terms and invalid cash overrides", () => {
  const periods = months(2);
  const custom = patch => [{ ...periods[0], ...patch }, periods[1]];
  expect(rows(start(loan({ rate: { partsPerHundredMillion: "100000000" } }), periods))[0].interestMinor).toBe("2400000");
  for (const rate of [{ partsPerHundredMillion: "100000001" }, { ...loan().loan.rate, microBasisPoints: "1" },
    { ...loan().loan.rate, numerator: "1", denominator: "2" }]) {
    refuse(() => start(loan(), custom({ periodRate: rate })), "InvalidRate");
  }
  refuse(() => start(plan, custom({ periodRate: loan().loan.rate })), "InvalidPlan");
  refuse(() => start(loan(), custom({ scheduledPaymentMinor: "1" })), "InvalidPayment");
  refuse(() => start(loan(), [{ ...periods[0], scheduledPaymentMinor: "1" }]), "InvalidPayment");
  refuse(() => start(loan({ fixedFinalPayment: true, paymentMinor: "1" }), [periods[0]]), "InvalidPayment");
});

it("projects only touched records while retaining canonical calendars, counts and atomic diffs", () => {
  const periods = months(32);
  const edits = Array.from({ length: 256 }, (_, i) => create({ ...service, targetTotalMinor: String(3600000 + i) },
    periods, `sub-${String(i).padStart(3, "0")}`));
  const state = apply(empty, ...edits).state;
  const id = "sub-100";
  const one = apply(state, post(periods[0], id));
  expect(one.diff.recomputedDependents.map(change => change.element.named.key)).toEqual(["period/sub-100/m1"]);
  expect(one.state.schedules.filter(s => s.scheduleId !== id)).toEqual(state.schedules.filter(s => s.scheduleId !== id));
  const edit = { ...modify(service, periods.slice(1)), scheduleId: id };
  const next = apply(one.state, edit);
  expect(next.state.schedules[100].revisions).toHaveLength(2);
  expect(kit.validate({ state: next.state })).toEqual({ tx: "3" });
  refuse(() => apply(one.state, edit, post(periods[2], "sub-000")), "PostingOrder");
  const invalid = structuredClone(state);
  invalid.schedules[0].revisions[0].postedCount = 33;
  refuse(() => apply(invalid, post(periods[0], id)), "InvalidSnapshot");
  invalid.schedules[0].revisions[0].postedCount = 0;
  invalid.schedules[0].revisions[0].periods[0].startMs = "01";
  refuse(() => rows(invalid, id), "InvalidRequest");
  expect(canonical(apply(state, post(periods[0], id)))).toBe(canonical(one));
}, 15000);

it("accepts 8192 weighted lines and 32768 stored periods, then refuses one more", () => {
  const lines = freight(8192);
  const state = start(split, lines);
  expect(sum(rows(state))).toBe(-98765432n);
  bound(() => start(split, freight(8193)), "periods", 8192);
  const full = { ...state, schedules: ["a", "b", "c", "d"].map(scheduleId => ({ ...state.schedules[0], scheduleId })) };
  expect(kit.validate({ state: full })).toEqual({ tx: "1" });
  const posted = apply(full, post(lines[0], "b")).state;
  expect(rows(posted, "b")[0].posted).toBe(true);
  bound(() => apply(posted, create(plan, months(1))), "storedPeriods", 32768);
}, 15000);

it("round-trips 256 revisions through sparse storage and refuses the 257th", () => {
  const periods = months(257);
  const revisions = periods.slice(0, 256).map((p, i) => ({
    plan: { ...plan, targetTotalMinor: String(i + 1) }, periods: [p], postedCount: 1,
  }));
  const state = { ...empty, schedules: [{ currency: "USD", scheduleId, revisions }] };
  expect(fromRows(toRows(state))).toEqual(state);
  expect(sum(rows(state))).toBe(256n);
  bound(() => apply(state, modify(plan, periods.slice(256))), "revisions", 256);
});
