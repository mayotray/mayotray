import { expect, it } from "vitest";
import { canonical, compileBuild, HostError, run } from "@mayotray/host";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createTimesheets, fromRows, TimesheetsError, toRows } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { ctx, exercise } from "./payroll.ts";

const bytes = loadTimesheetsWasm();
const wasm = compileBuild(bytes);
const kit = createTimesheets({ wasm });
const root = (policy = {}) => kit.init({ ctx, policy: { weekStartDay: 4, ...policy } }).state;
const input = state => ({ state, ctx, baseTx: state.tx });
const apply = (state, ...edits) => kit.apply({ ...input(state), edits }).state;
const record = entry => ({ op: "recordEntry", entry });
const shift = (workDay, n, more = {}) => ({
  id: `e${workDay}`, workerId: "worker", workDay, kind: "work", costCode: `job${workDay}`, hourlyRateMinor: 2400,
  startMs: workDay * 86400000, endMs: workDay * 86400000 + n * 60000, ...more,
});
const refusal = (fn, code, details = {}) => expect(fn).toThrow(expect.objectContaining({
  name: "TimesheetsError", code, details: expect.objectContaining(details),
}));
const weeklyOt = { thresholdMinutes: 2400, multiplierBps: 15000 };
const dailyOt = { thresholdMinutes: 480, multiplierBps: 15000 };
const dailyDoubleTime = { thresholdMinutes: 720, multiplierBps: 20000 };

it("matches a minute-by-minute big integer oracle over 50 workers and posts valued movements to a balanced ledger", () => {
  const { state, summary, costs } = exercise(bytes);
  expect(state.events).toHaveLength(750);
  expect(summary.workers).toHaveLength(50);
  const totals = (rows, key) => rows.reduce((n, row) => n + BigInt(row[key]), 0n);
  for (const key of ["regularMin", "weeklyOtMin", "dailyOtMin", "doubleTimeMin", "ptoMin", "holidayMin",
    "grossPayMinor", "burdenedCostMinor"]) {
    const amount = totals(summary.workers, key);
    expect(amount).toBeGreaterThan(0n);
    expect(totals(costs.jobs, key)).toBe(amount);
  }
  const ledger = createLedger({ wasm: loadLedgerWasm() });
  const currency = "USD";
  const { state: book } = ledger.apply({ ...input(ledger.init({ ctx }).state), edits: [
    ...costs.jobs.map(({ costCode: id }) => ({ op: "createAccount", id, currency, kind: "expense" })),
    { op: "createAccount", id: "payable", currency, kind: "liability" },
    ...costs.movements.map(({ amount, costCode, kind }) => ({
      op: "post", id: `${costCode}-${kind}`, date: "2026-12-31", lines: [
        { side: "debit", currency, amount, accountId: costCode },
        { side: "credit", currency, amount, accountId: "payable" },
      ],
    })),
  ] });
  const expected = String(totals(summary.workers, "burdenedCostMinor"));
  expect(ledger.trialBalance({ state: book }).totals).toEqual([{ currency, debits: expected, credits: expected }]);
});

it("counts only worked hours toward a 40-hour week and carries them into a filtered report", () => {
  const state = apply(root({ weeklyOt }), ...[600, 600, 600, 600, 120, 480, 480, 480].map((n, i) =>
    record(shift(i, n, i === 4 ? { kind: "holiday" } : i === 6 ? { kind: "pto" } : {}))));
  const period = { startDay: 5, endDay: 7 };
  expect(kit.summarizePeriod({ state, period }).workers[0]).toEqual({
    workerId: "worker", regularMin: 480, weeklyOtMin: 480, dailyOtMin: 0, doubleTimeMin: 0,
    holidayMin: 0, ptoMin: 480, grossPayMinor: 67200, burdenedCostMinor: 67200,
  });
  expect(kit.jobCostSummary({ state, period }).jobs[0].weeklyOtMin).toBe(480);
});

it("does not count premium minutes twice or trigger seventh-day pay after a missed day", () => {
  const policy = { weeklyOt, dailyOt, dailyDoubleTime, seventhDay: true };
  const state = apply(root(policy), ...[780, 540, 480, 480, 480, 500, 540].map((n, i) => record(shift(i, n))));
  const { workers } = kit.summarizePeriod({ state });
  expect(workers[0]).toMatchObject({ regularMin: 2400, weeklyOtMin: 480, dailyOtMin: 800, doubleTimeMin: 120 });
  const revised = kit.voidEntry({ ...input(state), actor: "lead", entryId: "e1", reason: "absent" }).state;
  expect(kit.summarizePeriod({ state: revised, period: { startDay: 6, endDay: 6 } }).workers[0])
    .toMatchObject({ regularMin: 0, weeklyOtMin: 480, dailyOtMin: 60, doubleTimeMin: 0 });
});

it("applies differential before premium, flags short meals, and respects explicit unpaid intervals", () => {
  const policy = { dailyOt, mealBreak: { afterMinutes: 360, requiredMinutes: 30, mode: "flag" },
    shiftDifferentials: [{ shiftTag: "night", hourlyAddMinor: 250 }, { shiftTag: "late", addBps: 1000 }] };
  const state = apply(root(policy), record(shift(0, 550, { shiftTag: "night", unpaidBreakMinutes: 10 })),
    record(shift(1, 240, { shiftTag: "late" })),
    record(shift(1, 270, { kind: "unpaid", id: "break", startMs: 86400000 + 240 * 60000 })),
    record(shift(1, 510, { id: "return", startMs: 86400000 + 270 * 60000 })));
  const { flags, workers } = kit.summarizePeriod({ state });
  expect(flags).toEqual([{ code: "MealMissing", entryId: "e0", minutes: 20, workerId: "worker" }]);
  expect(workers[0].grossPayMinor).toBe(25175 + 10560 + 9600);
});

it.each([["nearest", 60], ["floor", 75], ["ceil", 75]])("rounds punches independently in %s mode", (mode, minutes) => {
  const state = apply(root({ rounding: { incrementMinutes: 15, mode } }),
    record(shift(0, 76, { startMs: 8 * 60000 })));
  expect(kit.summarizePeriod({ state }).workers[0].regularMin).toBe(minutes);
});

it("conserves cents split across many low-rate jobs and handles the largest legal rate without precision loss", () => {
  const state = apply(root(), ...Array.from({ length: 60 }, (_, i) =>
    record(shift(i, 1, { hourlyRateMinor: 1, burdenBps: 5000 }))));
  const { jobs } = kit.jobCostSummary({ state });
  expect(jobs.filter(j => j.grossPayMinor)).toEqual([expect.objectContaining({ costCode: "job29", grossPayMinor: 1 })]);
  expect(jobs.filter(j => j.burdenedCostMinor)).toHaveLength(2);
  const large = apply(root({ holidayMultiplierBps: 50000, shiftDifferentials: [{ shiftTag: "x", addBps: 10000 }] }),
    record(shift(0, 1500, { kind: "holiday", shiftTag: "x", hourlyRateMinor: 5000000, burdenBps: 100000 })));
  expect(kit.summarizePeriod({ state: large }).workers[0])
    .toMatchObject({ grossPayMinor: 1250000000, burdenedCostMinor: 13750000000 });
});

it("replays dated leave grants, rejects duplicate credit and checks negative debt and rollover conservation", () => {
  const pto = { maxBalanceMinutes: 150, carryoverCapMinutes: 60, grantMinutesPerPeriod: 120, allowNegativeMinutes: 10 };
  const grant = startDay => ({ op: "grantPeriod", period: { startDay, endDay: startDay + 6 }, workerId: "worker" });
  const rollover = { op: "rollover", workerId: "worker", throughDay: 13 };
  const state = apply(root({ pto }), grant(0), grant(7), record(shift(1, 30, { kind: "pto" })), rollover,
    record(shift(14, 70, { kind: "pto" })));
  const account = period => kit.summarizePeriod({ state, period }).ptoBalances[0];
  expect(account({ startDay: 0, endDay: 13 })).toMatchObject({ grantedMin: 240, usedMin: 30, forfeitedMin: 150, balanceMin: 60 });
  expect(account({ startDay: 14, endDay: 20 })).toMatchObject({ openingMin: 60, usedMin: 70, balanceMin: -10 });
  refusal(() => apply(state, grant(12)), "InvalidGrant");
  refusal(() => apply(state, rollover), "InvalidRollover");
  refusal(() => apply(state, record(shift(15, 1, { kind: "pto" }))), "InsufficientPto");
});

it("rejects overlapping raw punches with both witnesses and reapplies approvals to corrections before locking", () => {
  const start = root({ requireApproval: true });
  const state = kit.recordEntry({ ...input(start), entry: shift(0, 240) }).state;
  const actor = "lead";
  const reason = "correct finish";
  const entryId = "e0";
  const overlapping = shift(0, 300, { startMs: 1, id: "second" });
  refusal(() => apply(state, record({ ...overlapping, startMs: 60000 })), "Overlap",
    { workerId: "worker", entryId: "second", otherId: "e0" });
  const approved = kit.approveEntry({ ...input(state), entryId, actor }).state;
  const revised = kit.amendEntry({ ...input(approved), actor, reason, entry: shift(0, 300) }).state;
  expect(revised.events.slice(0, 2)).toEqual(approved.events);
  refusal(() => kit.lockPeriod({ ...input(revised), actor, throughDay: 0 }), "ApprovalRequired");
  const locked = apply(revised, { op: "approveEntry", actor, entryId }, { op: "lockPeriod", actor, throughDay: 0 });
  refusal(() => kit.voidEntry({ ...input(locked), actor, entryId, reason }), "PeriodLocked");
  refusal(() => apply(locked, record(shift(0, 30, { id: "other", workerId: "someone" }))), "PeriodLocked");
  refusal(() => kit.validate({ state: { ...locked, events: locked.events.filter((_, i) => i !== 3) } }), "ApprovalRequired");
  expect(kit.summarizePeriod({ state }).workers[0].regularMin).toBe(240);
});

it("reserves the last journal slot for outstanding approvals, including across a batch", () => {
  const actor = "lead";
  const events = Array.from({ length: 16382 }, (_, throughDay) => ({ action: "lockPeriod", actor, throughDay }));
  const state = { ...root({ requireApproval: true }), events };
  const entry = record(shift(16384, 60));
  const lock = { op: "lockPeriod", actor, throughDay: 16382 };
  const limit = { reason: "events", observed: 16385, limit: 16384 };
  refusal(() => apply(state, lock, entry), "LimitExceeded", limit);
  const pending = apply(state, entry);
  refusal(() => apply(pending, lock), "LimitExceeded", limit);
  expect(apply(pending, { op: "approveEntries", actor, entryIds: ["e16384"] }).events).toHaveLength(16384);
  expect(apply({ ...root(), events }, lock, entry).events).toHaveLength(16384);
});

it("round-trips sparse rows and canonicalizes metadata in unsorted raw apply, amend and fork frames", () => {
  const metadata = { z: "last", a: "α" };
  const entry = shift(0, 60, { metadata });
  const state = { ...root(), events: [{ action: "recordEntry", entry }] };
  for (const request of [
    { v: 1, op: "apply", ...input(root()), edits: [record(entry)] },
    { v: 1, op: "apply", ...input(state), edits: [{ op: "amendEntry", actor: "lead", reason: "fix", entry }] },
    { v: 1, op: "fork", state },
  ]) {
    const frame = s => run(wasm, new TextEncoder().encode(s));
    expect(frame(JSON.stringify(request))).toEqual(frame(canonical(request)));
  }
  const rows = toRows(state);
  expect(fromRows(rows.toReversed())).toEqual(state);
  expect(() => fromRows([...rows, rows[1]])).toThrow(expect.objectContaining({ code: "CorruptHistory" }));
  expect(() => fromRows([{ ...rows[1], key: "7" }, rows[0]])).toThrow(expect.objectContaining({ code: "CorruptHistory" }));
});

it("enforces ABI version, strict edits, structured budgets, checked rates and typed refusals", () => {
  expect(kit.info()).toEqual({ abi: 1, schema: 1, kit: "mayotray.timesheets", hooks: [],
    capabilities: ["apply", "fork", "init", "jobCostSummary", "summarizePeriod", "validate"] });
  const state = root();
  refusal(() => root({ weekStartDay: 7 }), "InvalidPolicy");
  refusal(() => root({ dailyOt, dailyDoubleTime: { ...dailyDoubleTime, thresholdMinutes: 10 } }), "InvalidPolicy");
  refusal(() => apply(state, record(shift(1, 60, { hourlyRateMinor: 5000001 }))), "InvalidEntry");
  refusal(() => apply(state, record(shift(1, 60, { unknown: 0 }))), "InvalidRequest");
  refusal(() => apply(state, record(shift(1, 60, { hourlyRateMinor: 123.5 }))), "InvalidRequest");
  refusal(() => kit.transition({ ...input(state), target: state }), "AppendOnly");
  refusal(() => kit.apply({ state, ctx, baseTx: "1", edits: [record(shift(1, 60))] }), "Conflict", { headTx: "0" });
  refusal(() => apply(state, ...Array(1025).fill(record(shift(0, 60)))), "LimitExceeded",
    { reason: "edits", observed: 1025, limit: 1024 });
  refusal(() => apply({ ...state, tx: "18446744073709551615" }, record(shift(0, 60))), "Overflow");
  const cause = new Error("source");
  const error = new TimesheetsError("InvalidEntry", {}, { cause });
  expect(error).toBeInstanceOf(HostError);
  expect(error.cause).toBe(cause);
});
