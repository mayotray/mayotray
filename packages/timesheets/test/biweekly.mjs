import { ctx } from "./payroll.ts";

export const biweeklyPolicy = {
  weekStartDay: 1, defaultHourlyRateMinor: 1999, defaultBurdenBps: 1375, seventhDay: true,
  dailyOt: { thresholdMinutes: 480, multiplierBps: 15000 },
  dailyDoubleTime: { thresholdMinutes: 720, multiplierBps: 20000 },
  weeklyOt: { thresholdMinutes: 2400, multiplierBps: 15000 },
  mealBreak: { afterMinutes: 360, requiredMinutes: 30, mode: "deduct" },
  pto: { accrualMinutesPerWorkedHour: 3, maxBalanceMinutes: 4800, carryoverCapMinutes: 2400, allowNegativeMinutes: 0 },
};

export const punches = Array.from({ length: 3500 }, (_, i) => {
  const workerId = `w${1000 + Math.floor(i / 14)}`, d = i % 14, workDay = 4 + d;
  const startMs = (workDay * 1440 + 420) * 60000;
  return { id: `${workerId}-${d}`, workerId, workDay, startMs, endMs: startMs + 570 * 60000,
    kind: "work", costCode: `J${i % 5}` };
});

export function batches(kit, state, edits) {
  for (let i = 0; i < edits.length; i += 1024) {
    state = kit.apply({ state, ctx, baseTx: state.tx, edits: edits.slice(i, i + 1024) }).state;
  }
  return state;
}

export function biweekly(kit, entries, policy = biweeklyPolicy) {
  return batches(kit, kit.init({ ctx, policy }).state, entries.map(entry => ({ op: "recordEntry", entry })));
}
