import { canonical, compileBuild } from "@mayotray/host";
import { createTimesheets, type Balance, type Costs, type Entry, type LaborPolicy, type Summary, type Totals } from "@mayotray/timesheets";

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const period = { startDay: 4, endDay: 17 };
const policy: LaborPolicy = {
  weekStartDay: 1, seventhDay: true, holidayMultiplierBps: 17500,
  dailyOt: { thresholdMinutes: 480, multiplierBps: 15000 },
  dailyDoubleTime: { thresholdMinutes: 720, multiplierBps: 20000 },
  weeklyOt: { thresholdMinutes: 2400, multiplierBps: 15000 },
  rounding: { incrementMinutes: 15, mode: "nearest" },
  mealBreak: { afterMinutes: 360, requiredMinutes: 30, mode: "deduct" },
  shiftDifferentials: [{ shiftTag: "night", hourlyAddMinor: 250 }, { shiftTag: "late", addBps: 1000 }],
  pto: { accrualMinutesPerWorkedHour: 5, maxBalanceMinutes: 480, carryoverCapMinutes: 240, allowNegativeMinutes: 0 },
};

function punches() {
  const entries: Entry[] = [];
  for (let w = 0; w < 50; w++) {
    for (let d = 0; d < 14; d++) {
      const workDay = period.startDay + d;
      const workerId = `w${100 + w}`;
      const id = `${workerId}-${d}`;
      const kind = d === 9 && w % 4 === 0 ? "pto" : d === 2 && w % 5 === 0 ? "holiday" : "work";
      const duration = d === 0 ? 120 : kind === "pto" ? 90 : 375 + 15 * ((w * 7 + d * 11) % 30);
      const start = (workDay * 1440 + 420) * 60000;
      const entry: Entry = {
        workerId, id, kind, workDay, startMs: start + 180000, endMs: start + duration * 60000 - 60000,
        costCode: `job${(d + w) % 6}`, hourlyRateMinor: 1901 + w * 37, burdenBps: 1203 + d * 19,
        shiftTag: ["night", "late", "day"][(w + d) % 3]!,
        ...(kind === "work" && d !== 0 ? { unpaidBreakMinutes: [0, 10, 30][(d + w) % 3]! } : {}),
      };
      entries.push(entry);
      if (d === 0) entries.push({ ...entry, id: `${id}-b`, costCode: "fit", startMs: start + 120 * 60000,
        endMs: start + 330 * 60000 });
    }
  }
  return entries;
}

const zero = (): Totals => ({
  regularMin: 0, dailyOtMin: 0, weeklyOtMin: 0, doubleTimeMin: 0, holidayMin: 0, ptoMin: 0,
  grossPayMinor: 0, burdenedCostMinor: 0,
});
const round = (n: bigint, scale: bigint) => (n + scale / 2n) / scale;

function oracle(entries: Entry[]): { summary: Summary; costs: Costs } {
  const summary: Summary = { workers: [], flags: [], ptoBalances: [] };
  const costs: Costs = { jobs: [], movements: [] };
  const jobs = new Map<string, Totals>();
  for (const workerId of new Set(entries.map(e => e.workerId))) {
    const shifts = entries.filter(e => e.workerId === workerId);
    const worker = { workerId, ...zero() };
    const balance: Balance = { workerId, openingMin: 0, openingRemainder: 0, accruedMin: 0, remainder: 0,
      usedMin: 0, balanceMin: 0, forfeitedMin: 0, grantedMin: 0 };
    let wages = 0n, burden = 0n, earned = 0n;
    for (const monday of [4, 11]) {
      const days = new Set<number>();
      let regular = 0;
      for (let day = monday; day < monday + 7; day++) {
        let worked = 0;
        for (const e of shifts.filter(s => s.workDay === day)) {
          const job = jobs.get(e.costCode) ?? zero();
          jobs.set(e.costCode, job);
          const punch = (ms: number) => Number(round(BigInt(ms), 900000n)) * 15;
          const duration = punch(e.endMs) - punch(e.startMs);
          const manual = e.unpaidBreakMinutes ?? 0;
          const missing = e.kind === "work" && duration >= 360 ? 30 - manual : 0;
          if (missing) summary.flags.push({ code: "MealDeducted", entryId: e.id, workerId, minutes: missing });
          const rate = BigInt(e.hourlyRateMinor! + (e.shiftTag === "night" ? 250 : 0)) * (e.shiftTag === "late" ? 110n : 100n);
          const before = round(wages, 600000n);
          const beforeExtra = round(burden, 6000000000n);
          for (let m = manual + missing; m < duration; m++) {
            let bucket: keyof Totals;
            let percent = 100n;
            if (e.kind === "holiday") {
              bucket = "holidayMin";
              percent = 175n;
            } else if (e.kind === "pto") {
              bucket = "ptoMin";
              balance.usedMin++;
            } else {
              days.add(day);
              earned += 5n;
              worked++;
              if (worked > 720 || days.size === 7 && worked > 480) {
                bucket = "doubleTimeMin";
                percent = 200n;
              } else if (worked > 480 || days.size === 7) {
                bucket = "dailyOtMin";
                percent = 150n;
              } else if (regular === 2400) {
                bucket = "weeklyOtMin";
                percent = 150n;
              } else {
                regular++;
                bucket = "regularMin";
              }
            }
            job[bucket]++;
            worker[bucket]++;
            wages += rate * percent;
            burden += rate * percent * BigInt(e.burdenBps!);
          }
          balance.accruedMin = Number(earned / 60n);
          balance.remainder = Number(earned % 60n);
          balance.balanceMin = balance.accruedMin - balance.usedMin - balance.forfeitedMin;
          if (balance.balanceMin > 480) {
            balance.forfeitedMin += balance.balanceMin - 480;
            balance.balanceMin = 480;
          }
          const gross = Number(round(wages, 600000n) - before);
          job.grossPayMinor += gross;
          job.burdenedCostMinor += gross + Number(round(burden, 6000000000n) - beforeExtra);
        }
      }
    }
    worker.grossPayMinor = Number(round(wages, 600000n));
    worker.burdenedCostMinor = worker.grossPayMinor + Number(round(burden, 6000000000n));
    summary.workers.push(worker);
    summary.ptoBalances.push(balance);
  }
  for (const costCode of [...jobs.keys()].sort()) {
    const item = jobs.get(costCode)!;
    costs.jobs.push({ costCode, ...item });
    costs.movements.push({ costCode, kind: "wages", amount: String(item.grossPayMinor) },
      { costCode, kind: "burden", amount: String(item.burdenedCostMinor - item.grossPayMinor) });
  }
  return { summary, costs };
}

export function exercise(wasm: Uint8Array<ArrayBuffer>) {
  const kit = createTimesheets({ wasm: compileBuild(wasm) });
  const entries = punches();
  const expected = oracle(entries);
  const { state } = kit.apply({ ...kit.init({ ctx, policy }), ctx, baseTx: "0",
    edits: entries.reverse().map(entry => ({ op: "recordEntry", entry })) });
  const summary = kit.summarizePeriod({ state, period });
  const costs = kit.jobCostSummary({ state, period });
  if (canonical(summary) !== canonical(expected.summary)) throw Error("Biweekly labor or leave mismatch");
  if (canonical(costs) !== canonical(expected.costs)) throw Error("Job allocations differ from independent oracle");
  return { state, summary, costs };
}

export async function publish(wasm: Uint8Array<ArrayBuffer>) {
  const kit = createTimesheets({ wasm });
  const overnight = kit.init({ ctx, policy: {
    weekStartDay: 1, regularRateBasis: "weighted_average", requireApproval: true,
    weeklyOt: { thresholdMinutes: 360, multiplierBps: 15000 },
    mealBreaks: [{ afterMinutes: 301, requiredMinutes: 30, mode: "deduct" },
      { afterMinutes: 601, requiredMinutes: 60, mode: "deduct" }],
  } });
  const shift = { shiftId: "night", workerId: "w", kind: "work" } as const;
  const midnight = 5 * 86400000;
  const { state } = kit.apply({ ...overnight, baseTx: "0", ctx, edits: [
    { op: "recordEntry", entry: { ...shift, id: "am", workDay: 5, costCode: "B", hourlyRateMinor: 3000,
      startMs: midnight, endMs: midnight + 270 * 60000 } },
    { op: "recordEntry", entry: { ...shift, id: "pm", workDay: 4, costCode: "A", hourlyRateMinor: 2000,
      startMs: midnight - 240 * 60000, endMs: midnight } },
    { op: "approveEntries", actor: "lead", entryIds: ["pm", "am"] },
    { op: "lockPeriod", actor: "lead", throughDay: 10 },
  ] });
  const summary = kit.summarizePeriod({ state: kit.fromRows(kit.toRows(state)) });
  if (summary.workers[0]?.grossPayMinor !== 22500 || summary.flags[0]?.minutes !== 30) throw Error("Overnight pay mismatch");
  const bytes = new TextEncoder().encode(canonical({ ...exercise(wasm), overnight: { state, summary, costs: kit.jobCostSummary({ state }) } }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
