import { expect, it } from "vitest";
import { createTimesheets, fromRows, toRows } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { batches, biweekly, biweeklyPolicy, punches } from "./biweekly.mjs";
import { ctx, period } from "./payroll.ts";

const kit = createTimesheets({ wasm: loadTimesheetsWasm() });
const actor = "lead", reason = "correction";
const { dailyOt, dailyDoubleTime, weeklyOt, mealBreak, pto } = biweeklyPolicy;
const rates = { weekStartDay: 1, defaultHourlyRateMinor: 2000 };
const punch = (id, workDay, start, minutes, extra = {}) => {
  const startMs = (workDay * 1440 + start) * 60000;
  return { workerId: "w", id, costCode: id, kind: "work", workDay, startMs, endMs: startMs + minutes * 60000, ...extra };
};
const record = entry => ({ op: "recordEntry", entry });
const amend = entry => ({ op: "amendEntry", entry, actor, reason });
const cancel = entryId => ({ op: "voidEntry", entryId, actor, reason });
const approve = entryId => ({ op: "approveEntry", entryId, actor });
const lock = throughDay => ({ op: "lockPeriod", actor, throughDay });
const input = state => ({ ctx, state, baseTx: state.tx });
const apply = (state, ...edits) => kit.apply({ ...input(state), edits }).state;
const init = policy => kit.init({ ctx, policy: { ...rates, ...policy } }).state;
const journal = (policy, entries) => apply(init(policy), ...entries.map(record));
const read = (state, days = {}) => [kit.summarizePeriod({ state, ...days }), kit.jobCostSummary({ state, ...days })];
const day = n => ({ period: { startDay: n, endDay: n } });
const fails = (run, code, details = {}) => expect(run).toThrow(expect.objectContaining({ code, details: expect.objectContaining(details) }));

it("keeps every locked St. John’s result unchanged when the intervening Nov 7 minute is added, amended or voided", () => {
  const entries = [punch("first", 14919, 1290, 300), punch("last", 14919, 1591, 59)];
  const gap = punch("new", 14920, 150, 1, { kind: "unpaid" });
  const later = punch("new", 14920, 240, 1, { kind: "unpaid" });
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/St_Johns", year: "numeric", month: "2-digit", day: "2-digit" });
  for (const e of [...entries, gap]) {
    for (let t = e.startMs; t < e.endMs; t += 60000) expect(fmt.format(t)).toBe(e.workDay === 14919 ? "2010-11-06" : "2010-11-07");
  }
  for (const policy of [{ mealBreak, requireApproval: true }, { mealBreaks: [mealBreak], requireApproval: true, pto }]) {
    const close = rows => apply(journal(policy, rows), approve("first"), approve("last"), lock(14919));
    const frozen = close(entries);
    const expected = read(frozen, day(14919));
    expect(expected[0].workers[0]).toMatchObject({ regularMin: 330, grossPayMinor: 11000 });
    expect(expected[0].flags).toEqual([{ code: "MealDeducted", entryId: "first", minutes: 29, workerId: "w" }]);
    expect(expected[1].jobs.map(j => j.grossPayMinor)).toEqual([10000, 1000]);
    const inserted = apply(frozen, record(gap));
    const held = close([...entries, gap]);
    for (const state of [inserted, apply(inserted, amend(later)), apply(apply(frozen, record(later)), amend(gap)),
      apply(inserted, cancel("new")), held, apply(held, cancel("new"))]) {
      expect(kit.validate({ state })).toEqual({ tx: state.tx });
      expect(read(state, day(14919))).toEqual(expected);
    }
    fails(() => apply(frozen, record({ ...gap, workDay: 14919 })), "PeriodLocked");
  }
});

it.each([[20, 20, 20, 30, 30], [30, 30, 20, 20, 20]])("prices the whole worker-week when the first rate is $%i", (...hourly) => {
  const entries = hourly.map((r, i) => punch(`r${i}`, 4 + i, 420, 600, { hourlyRateMinor: r * 100 }));
  const original = read(journal({ weeklyOt }, entries));
  expect(original[0].workers[0].grossPayMinor).toBe(hourly[0] === 20 ? 135000 : 130000);
  expect(read(journal({ weeklyOt, regularRateBasis: "entry_rate" }, entries))).toEqual(original);
  const state = journal({ weeklyOt, regularRateBasis: "weighted_average" }, entries.toReversed());
  const [summary, costs] = read(state);
  expect(summary.workers[0]).toMatchObject({ regularMin: 2400, weeklyOtMin: 600, grossPayMinor: 132000 });
  expect(costs.jobs.reduce((n, j) => n + j.grossPayMinor, 0)).toBe(132000);
  expect(read(state, day(8))[0].workers[0].grossPayMinor).toBe(hourly[4] * 1000 + 12000);
});

it("locks a weighted workweek, including any overnight dependency on its last open day, only for the affected worker", () => {
  const shiftId = "overnight";
  const entries = [punch("mon", 4, 420, 600), punch("sun", 10, 1200, 240, { shiftId, hourlyRateMinor: 3000 }),
    punch("next", 11, 0, 270, { shiftId })];
  const state = apply(journal({ dailyOt, mealBreak, regularRateBasis: "weighted_average" }, entries), lock(4));
  const late = punch("late", 5, 0, 60);
  for (const edit of [record(late), cancel("sun"), amend({ ...entries[1], hourlyRateMinor: 900 }),
    cancel("next"), record(punch("more", 11, 270, 60, { shiftId })), amend({ ...entries[2], shiftId: "other" })]) {
    fails(() => apply(state, edit), "PeriodLocked");
  }
  const next = apply(state, record({ ...late, workerId: "other" }), record(punch("tue", 12, 0, 60)), approve("sun"));
  expect(read(next, day(4))).toEqual(read(state, day(4)));
  fails(() => kit.validate({ state: { ...state, events: [...state.events, { action: "recordEntry", entry: late }] } }), "PeriodLocked");
});

it("allocates fractional weekly wages and unrounded burden by largest remainder against an independent BigInt oracle", () => {
  const distribute = (nums, d) => {
    const parts = nums.map(x => x / d);
    const ranked = nums.map((n, i) => ({ i, r: n % d })).sort((a, b) => a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1);
    const cents = (nums.reduce((a, b) => a + b) + d / 2n) / d - parts.reduce((a, b) => a + b);
    for (const { i } of ranked.slice(0, Number(cents))) parts[i]++;
    return parts;
  };
  for (let k = 0; k < 48; k++) {
    const rows = Array.from({ length: 7 }, (_, i) => {
      const minutes = (k * 157 + i * 349) % 900 + 1;
      const hourlyRateMinor = k === 0 ? 5000000 : (k * 313 + i * 929) % 5001;
      const burdenBps = k === 0 ? 100000 : (k * 673 + i * 257) % 10001;
      return punch(`job${i}`, 4 + i, 0, minutes, { hourlyRateMinor, burdenBps, shiftTag: "night" });
    });
    const policy = { regularRateBasis: "weighted_average", dailyOt, dailyDoubleTime, weeklyOt,
      shiftDifferentials: [{ shiftTag: "night", addBps: k === 0 ? 10000 : 1237 }] };
    const state = journal(policy, rows.toReversed());
    const [summary, costs] = read(state);
    const minutes = rows.map(e => BigInt((e.endMs - e.startMs) / 60000));
    const straight = minutes.map((m, i) => m * BigInt(rows[i].hourlyRateMinor) * (k === 0 ? 20000n : 11237n));
    const totalMinutes = minutes.reduce((a, b) => a + b);
    const totalStraight = straight.reduce((a, b) => a + b);
    let regular = 0n;
    const nums = minutes.map((m, i) => {
      let half = 0n;
      for (let t = 0n; t < m; t++) {
        if (t >= 720n) half += 2n;
        else if (t >= 480n || regular === 2400n) half++;
        else regular++;
      }
      return 2n * straight[i] * totalMinutes + half * totalStraight;
    });
    const d = 1200000n * totalMinutes;
    const gross = distribute(nums, d);
    const burden = distribute(nums.map((n, i) => n * BigInt(rows[i].burdenBps)), d * 10000n);
    for (const [i, job] of costs.jobs.entries()) {
      expect(BigInt(job.grossPayMinor)).toBe(gross[i]);
      expect(BigInt(job.burdenedCostMinor)).toBe(gross[i] + burden[i]);
      expect(read(state, day(4 + i))[1].jobs).toEqual([job]);
    }
    expect(BigInt(summary.workers[0].grossPayMinor)).toBe(gross.reduce((a, b) => a + b));
    expect(costs.movements.reduce((a, b) => a + BigInt(b.amount), 0n)).toBe([...gross, ...burden].reduce((a, b) => a + b));
  }
});

it("excludes paid leave and holiday from the regular rate and does not blend across workers or weeks", () => {
  const state = journal({ regularRateBasis: "weighted_average", dailyOt, holidayMultiplierBps: 20000 }, [
    punch("work", 4, 0, 600), punch("leave", 5, 0, 480, { hourlyRateMinor: 9000, kind: "pto" }),
    punch("holiday", 6, 0, 480, { hourlyRateMinor: 3000, kind: "holiday" }),
    punch("next", 11, 0, 600, { hourlyRateMinor: 4000 }), punch("other", 4, 0, 600, { hourlyRateMinor: 5000, workerId: "x" }),
  ]);
  expect(read(state)[0].workers.map(w => w.grossPayMinor)).toEqual([186000, 55000]);
  expect(read(state, day(4))[0].workers.map(w => w.grossPayMinor)).toEqual([22000, 55000]);
});

it("keeps extreme weighted products exact and breaks residual-cent ties chronologically", () => {
  const rows = Array.from({ length: 1024 }, (_, i) => punch(`p${i}`, 4, i * 1500, 1500, { shiftTag: "max" }));
  const regularRateBasis = "weighted_average";
  const state = journal({ regularRateBasis, defaultHourlyRateMinor: 5000000, defaultBurdenBps: 100000,
    shiftDifferentials: [{ shiftTag: "max", addBps: 10000 }], dailyOt: { thresholdMinutes: 0, multiplierBps: 50000 } },
  rows.toReversed());
  expect(kit.summarizePeriod({ state }).workers[0]).toMatchObject({ grossPayMinor: 1280000000000, burdenedCostMinor: 14080000000000 });
  const tie = journal({ regularRateBasis, defaultHourlyRateMinor: 10, defaultBurdenBps: 10000 },
    [punch("a", 4, 2, 1), punch("b", 4, 1, 1), punch("c", 4, 0, 1)]);
  expect(read(tie)[1].movements).toEqual([
    { amount: "1", costCode: "c", kind: "wages" }, { amount: "1", costCode: "c", kind: "burden" },
  ]);
});

it("supports cumulative meal thresholds without double deductions, and checks the threshold boundaries", () => {
  const mealBreaks = [301, 601].map((afterMinutes, i) => ({ afterMinutes, requiredMinutes: 30 * (i + 1), mode: "flag" }));
  for (const [minutes, rest, missing] of [[300, 0, 0], [301, 0, 30], [600, 30, 0], [601, 0, 60], [780, 30, 30], [780, 60, 0]]) {
    const entries = [punch("long", 4, 420, minutes, { unpaidBreakMinutes: rest })];
    const [flagged] = read(journal({ mealBreaks }, entries));
    expect(flagged.workers[0].regularMin).toBe(minutes - rest);
    expect(flagged.flags.map(f => [f.code, f.minutes])).toEqual(missing ? [["MealMissing", missing]] : []);
    const [deducted] = read(journal({ mealBreaks: mealBreaks.map(m => ({ ...m, mode: "deduct" })) }, entries));
    expect(deducted.workers[0].regularMin).toBe(minutes - rest - missing);
  }
  const long = punch("long", 4, 420, 780, { unpaidBreakMinutes: 30 });
  expect(read(journal({ mealBreak: mealBreaks[0], dailyOt, dailyDoubleTime }, [long]))[0].flags).toEqual([]);
  for (const rules of [[], mealBreaks.toReversed(), [mealBreaks[0], mealBreaks[0]]]) fails(() => init({ mealBreaks: rules }), "InvalidPolicy");
  fails(() => init({ mealBreak, mealBreaks }), "InvalidPolicy");
  fails(() => init({ mealBreaks: Array(17).fill(mealBreak) }), "LimitExceeded", { reason: "mealBreaks", observed: 17, limit: 16 });
});

it("groups explicit shifts over midnight without moving daily OT or accepting locked shift changes", () => {
  const entries = [punch("x", 4, 1200, 240), punch("y", 5, 0, 270)];
  const policy = { dailyOt, mealBreak };
  expect(read(journal(policy, entries))[0].workers[0].grossPayMinor).toBe(17000);
  const tagged = entries.map(e => ({ ...e, shiftId: "night" }));
  const state = journal(policy, tagged.toReversed());
  const [summary, costs] = read(state);
  expect(summary.workers[0]).toMatchObject({ regularMin: 480, dailyOtMin: 0, grossPayMinor: 16000 });
  expect(summary.flags).toEqual([{ code: "MealDeducted", workerId: "w", entryId: "x", minutes: 30 }]);
  expect(costs.jobs.map(j => j.regularMin)).toEqual([240, 240]);
  const locked = apply(state, lock(4));
  const more = punch("z", 5, 270, 30, { shiftId: "night" });
  for (const edit of [record(more), cancel("y"), amend(entries[1])]) fails(() => apply(locked, edit), "PeriodLocked");
  const other = apply(locked, record({ ...more, shiftId: "late" }));
  fails(() => apply(other, amend(more)), "PeriodLocked");
  expect(read(apply(other, record({ ...more, id: "other", workerId: "s" })), day(4))).toEqual(read(locked, day(4)));
  fails(() => journal(policy, [{ ...more, shiftId: "" }]), "InvalidEntry");
});

it("preserves explicit rest versus a split shift and checks absolute overlaps even in subsequently voided history", () => {
  const am = punch("am", 4, 420, 240), pm = punch("pm", 4, 960, 360);
  const gap = punch("gap", 4, 660, 300, { kind: "unpaid" });
  const policy = { mealBreak, dailyOt };
  expect(read(journal(policy, [am, pm]))[0].workers[0].grossPayMinor).toBe(20500);
  expect(read(journal(policy, [am, gap, pm]))[0].workers[0].grossPayMinor).toBe(22000);
  const night = punch("n", 4, 1320, 510), early = punch("early", 5, 360, 90);
  const state = journal(policy, [night]);
  const midnight = [punch("n1", 4, 1320, 120), punch("n2", 5, 0, 390)];
  expect(read(journal({ dailyOt }, [night]))[0].workers[0].grossPayMinor).toBe(17500);
  expect(read(journal({ dailyOt }, midnight))[0].workers[0].grossPayMinor).toBe(17000);
  expect(read(state)[0].workers[0].grossPayMinor).toBe(16000);
  expect(read(journal(policy, midnight))[0].flags[0]).toMatchObject({ entryId: "n2", minutes: 30 });
  fails(() => apply(state, record(early), cancel("early")), "Overlap", { entryId: "early", otherId: "n", workerId: "w" });
  const touching = apply(state, record(punch("after", 5, 390, 60)));
  expect(kit.validate({ state: touching })).toEqual({ tx: touching.tx });
  fails(() => apply(touching, amend({ ...early, id: "after" })), "Overlap", { otherId: "n" });
  expect(kit.validate({ state: apply(state, cancel("n"), record(early)) })).toEqual({ tx: "2" });
});

it("rejects a partial approval batch atomically and applies limits before decoding oversized arrays", () => {
  const state = journal({ requireApproval: true }, [punch("a", 4, 0, 60), punch("b", 4, 60, 60)]);
  const batch = entryIds => kit.approveEntries({ ...input(state), actor, entryIds });
  fails(() => batch([]), "InvalidRequest");
  fails(() => batch(["a", "b", "a"]), "AlreadyApproved");
  fails(() => batch(["a", "unknown"]), "UnknownEntry");
  fails(() => batch(Array(16385).fill("a")), "LimitExceeded", { reason: "entryIds", observed: 16385, limit: 16384 });
  fails(() => kit.validate({ state: { ...state, events: Array(16385).fill({}) } }), "LimitExceeded",
    { reason: "events", observed: 16385, limit: 16384 });
  expect(read(state)[0].flags).toHaveLength(2);
  expect(batch(["a", "b"]).diff.changedInputs.map(c => c.element.named.key)).toEqual(["entry/a", "entry/b"]);
});

it("records, approves and locks 250 × 14 in one journal with batch or individual approvals", { timeout: 30000 }, () => {
  const state = biweekly(kit, punches.toReversed(), { ...biweeklyPolicy, requireApproval: true });
  const entryIds = punches.map(e => e.id);
  const partial = batches(kit, state, entryIds.slice(0, 596).map(approve));
  fails(() => apply(partial, lock(17)), "ApprovalRequired");
  const single = batches(kit, partial, [...entryIds.slice(596).map(approve), lock(17)]);
  const batch = kit.apply({ ...input(state), edits: [{ op: "approveEntries", actor, entryIds }, lock(17)] });
  expect(single.events).toHaveLength(7001);
  expect(batch.state.events).toHaveLength(3502);
  expect(batch.diff.changedInputs).toHaveLength(3501);
  expect(batch.diff.recomputedDependents).toHaveLength(251);
  expect(fromRows(toRows(single).toReversed())).toEqual(single);
  for (const s of [single, batch.state]) expect(kit.validate({ state: s })).toEqual({ tx: s.tx });
  const [summary, costs] = read(single, { period });
  expect(read(batch.state, { period })).toEqual([summary, costs]);
  expect(summary.workers).toHaveLength(250);
  expect(summary.flags).toHaveLength(3500);
  expect(summary.flags.every(f => f.minutes === 30 && f.code === "MealDeducted")).toBe(true);
  expect(summary.ptoBalances.every(b => b.balanceMin === 378)).toBe(true);
  expect(summary.workers.every(w => w.regularMin === 4800 && w.dailyOtMin === 1680 && w.weeklyOtMin === 960 &&
    w.doubleTimeMin === 120 && w.grossPayMinor === 299850 && w.burdenedCostMinor === 341079)).toBe(true);
  expect(costs.jobs.reduce((a, j) => a + j.grossPayMinor, 0)).toBe(74962500);
  expect(costs.movements.reduce((a, j) => a + Number(j.amount), 0)).toBe(85269750);
});
