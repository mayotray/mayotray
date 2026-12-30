import { expect, it } from "vitest";
import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { ctx, examples, exercise, input, period, sum } from "./statement.mjs";

const wasm = loadAllocationsWasm();
const kit = createAllocations({ wasm });
const root = kit.init({ ctx }).state;
const round = (n, d) => (2n * n + d) / (2n * d);
const abs = x => x < 0n ? -x : x;
const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;
const overlap = (periods, from, until) => periods.map(({ startMs, endMs }) =>
  max(0n, min(BigInt(endMs), BigInt(until)) - max(BigInt(startMs), BigInt(from))));

function split(target, weights, policy) {
  const total = weights.reduce((a, b) => a + b);
  const sign = target < 0n ? -1n : 1n;
  const numerators = weights.map(w => abs(target) * w);
  const shares = numerators.map(n => n / total);
  const left = abs(target) - shares.reduce((a, b) => a + b);
  const indexes = weights.flatMap((weight, i) => weight > 0n ? [i] : []);
  if (policy === "largest_remainder") {
    indexes.sort((i, j) => {
      const a = numerators[i] % total, b = numerators[j] % total;
      return a > b ? -1 : a < b ? 1 : i - j;
    });
    for (const i of indexes.slice(0, Number(left))) shares[i]++;
  } else {
    shares[policy === "first_period" ? indexes[0] : indexes.at(-1)] += left;
  }
  return shares.map(n => sign * n);
}

function assetCharges(plan, periods) {
  const { formula, costMinor, salvageMinor, switchToStraightLine } = plan.depreciation;
  const book = BigInt(costMinor), salvage = BigInt(salvageMinor);
  if (formula !== "double_declining_balance") {
    const weights = periods.map(({ weight }, i) => formula === "sum_of_years_digits"
      ? BigInt(periods.length - i) : formula === "units_of_production" ? BigInt(weight) : 1n);
    return split(book - salvage, weights, plan.remainderPolicy);
  }
  const charges = [];
  let balance = book;
  const n = BigInt(periods.length);
  for (let left = periods.length; left > 0; left--) {
    const basis = balance - salvage;
    if (switchToStraightLine && basis * n >= 2n * balance * BigInt(left)) {
      return [...charges, ...split(basis, Array(left).fill(1n), plan.remainderPolicy)];
    }
    const next = left === 1 ? salvage : max(salvage, balance - round(2n * balance, n));
    charges.push(balance - next);
    balance = next;
  }
  return charges;
}

function annuity(loan, periods) {
  const a = BigInt(loan.rate.numerator ?? loan.rate.microBasisPoints);
  const b = BigInt(loan.rate.denominator ?? "100000000");
  let balance = BigInt(loan.principalMinor);
  let debt = balance, credits = 0n, scale = 1n;
  for (let i = 0; i < periods.length; i++) {
    scale *= b;
    debt *= a + b;
    credits = credits * (a + b) + scale;
  }
  const due = loan.paymentMinor ? BigInt(loan.paymentMinor) : round(debt, credits);
  return periods.map((_, i) => {
    const interest = round(balance * a, b);
    const principal = i === periods.length - 1 ? balance : min(balance, due - interest);
    balance -= principal;
    return [principal, interest, balance];
  });
}

function verify({ plan, periods }, result) {
  let expected;
  switch (plan.method) {
    case "depreciation":
      expected = assetCharges(plan, periods);
      break;
    case "amortization": {
      const table = annuity(plan.loan, periods);
      expect(result.periods.map(row => [row.principalMinor, row.interestMinor, row.endingBalanceMinor].map(BigInt))).toEqual(table);
      expect(result.periods.at(-1).endingBalanceMinor).toBe("0");
      expected = table.map(([principal]) => principal);
      break;
    }
    default: {
      const weights = plan.method === "exact_day_proration" ? overlap(periods, plan.serviceStartMs, plan.serviceEndMs)
        : periods.map(p => plan.method === "weighted_split" ? BigInt(p.weight) : 1n);
      expected = split(BigInt(plan.targetTotalMinor), weights, plan.remainderPolicy);
    }
  }
  expect(result.periods.map(p => BigInt(p.amountMinor))).toEqual(expected);
  expect(sum(result.periods)).toEqual(BigInt(result.targetTotalMinor));
  expect(sum(result.periods)).toEqual(expected.reduce((a, b) => a + b));
}

it("compares every row of 240 seeded schedules with independent BigInt rational calculations", () => {
  let seed = 0x12345678;
  const random = n => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  const policies = ["first_period", "last_period", "largest_remainder"];
  const formulas = ["straight_line", "sum_of_years_digits", "units_of_production", "double_declining_balance"];
  for (let trial = 0; trial < 240; trial++) {
    const count = 2 + random(37);
    let at = -500000;
    const periods = Array.from({ length: count }, (_, i) => {
      const start = at;
      at += 100000 + random(900000);
      return { ...period(`p${i}`, start, at), weight: String(i === 0 ? 1 : random(500000)) };
    });
    const magnitude = 1n + BigInt(random(9000000)) + (trial % 4 === 0 ? 9007199254740992n : 0n);
    const shared = { targetTotalMinor: String(trial % 2 ? -magnitude : magnitude), remainderPolicy: policies[trial % 3] };
    const k = Math.floor(trial / 5);
    const formula = formulas[k % 4];
    const plan = [
      { method: "even_periods", ...shared },
      { method: "weighted_split", ...shared },
      { method: "exact_day_proration", ...shared, serviceStartMs: String(-500000 + random(100000)),
        serviceEndMs: String(at - random(100000)) },
      { method: "depreciation", remainderPolicy: shared.remainderPolicy,
        depreciation: { formula, costMinor: String(magnitude + 1000n), salvageMinor: String(random(1000)),
          ...(formula === "double_declining_balance" && { switchToStraightLine: k % 8 === 3 }) } },
      { method: "amortization", loan: { principalMinor: String(magnitude),
        rate: k % 2 ? { numerator: String(random(10)), denominator: "1200" } : { microBasisPoints: String(random(500000)) },
        ...(k % 3 === 0 && { paymentMinor: String(magnitude / 10n + 1n) }) } },
    ][trial % 5];
    const scheduleId = `trial-${trial}`;
    const { state } = kit.createSchedule({ ...input(root), periods, plan, scheduleId, currency: "USD" });
    verify({ plan, periods }, kit.getSchedule({ state, scheduleId }));
  }
}, 20000);

it("reconciles 12 months through a mid-June upgrade and cancellation, DDB switch, 360 payments and 1000 freight lines", () => {
  const { contract, schedules } = exercise(wasm);
  verify(examples[0], contract.original);
  schedules.forEach((result, i) => verify(examples[i + 1], result));
  const { locked, revised, final, canceled } = contract;
  const revisions = canceled.schedules[0].revisions;
  const [initial, stub, upgrade] = revisions;
  const prior = contract.original.periods.slice(0, 5);
  expect(initial.postedCount).toBe(5);
  expect(stub.postedCount).toBe(1);
  expect(sum(locked) - sum(prior)).toBe(split(120001n - sum(prior),
    overlap(stub.periods, stub.plan.serviceStartMs, stub.plan.serviceEndMs), "largest_remainder")[0]);
  expect(revised.periods.slice(6).map(row => BigInt(row.amountMinor))).toEqual(split(168907n - sum(locked),
    overlap(upgrade.periods, upgrade.plan.serviceStartMs, upgrade.plan.serviceEndMs), "largest_remainder"));
  expect(final.periods.at(-1)).toMatchObject({ amountMinor: "-1988", periodId: "settlement", posted: false });
  expect(sum(final.periods)).toBe(95123n);
  expect(schedules[0].periods.at(-1).amountMinor).toBe("56598");
  expect(schedules[1].periods[0]).toMatchObject({ principalMinor: "36046", interestMinor: "125000" });
});

it("allocates all 5000 freight credits against one denominator and one remainder ranking", () => {
  const plan = { method: "weighted_split", targetTotalMinor: "-98765432", remainderPolicy: "largest_remainder" };
  const periods = Array.from({ length: 5000 }, (_, i) => ({
    ...period(`sku-${i}`, 0, 1), weight: String((7919 * i) % 2500000),
  }));
  const scheduleId = "freight";
  const { state } = kit.createSchedule({ ...input(root), periods, plan, scheduleId, currency: "USD" });
  verify({ plan, periods }, kit.getSchedule({ state, scheduleId }));
});
