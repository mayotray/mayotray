import { createTimesheets } from "@mayotray/timesheets";
import { loadTimesheetsWasm } from "@mayotray/timesheets/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const period = { startDay: 1, endDay: 7 };
const workerId = "alex";
const kit = createTimesheets({ wasm: loadTimesheetsWasm() });
const policy = { weekStartDay: 1, requireApproval: true, defaultBurdenBps: 1000, pto: {
  accrualMinutesPerWorkedHour: 3, maxBalanceMinutes: 1000, carryoverCapMinutes: 500, allowNegativeMinutes: 0,
} };
const { state } = kit.apply({ ctx, ...kit.init({ ctx, policy }), baseTx: "0", edits: durableFixtures.timesheets.edits() });
const fixture = (fields, project) => () => {
  const input = { source: { kind: "snapshot", snapshot: state }, limit: 8, skip: 0, ...fields };
  const page = (all, tx = state.tx) => {
    const rows = all.slice(input.skip, input.skip + input.limit);
    return { tx, rows, omitted: all.length - rows.length, total: all.length };
  };
  return [{ input, output: project(input, page) }];
};
const audit = (page, snapshot) => {
  const { flags } = kit.summarizePeriod({ state: snapshot });
  return { ...page(flags, snapshot.tx), clean: flags.every(f => f.code === "MealDeducted") };
};

export const fixtures = {
  "mayotray.timesheets.inspect": fixture({}, (_, page) => page(kit.summarizePeriod({ state }).workers)),
  "mayotray.timesheets.audit": fixture({}, (_, page) => audit(page, state)),
  "mayotray.timesheets.trace": fixture({ workerId }, (input, page) =>
    page(state.events.filter(e => e.entry.workerId === input.workerId))),
  "mayotray.timesheets.impact": fixture({ workerId }, (input, page) => {
    const codes = state.events.filter(e => e.entry.workerId === input.workerId).map(e => e.entry.costCode);
    return page(kit.jobCostSummary({ state }).jobs.filter(job => codes.includes(job.costCode)));
  }),
  "mayotray.timesheets.preview": fixture({ ctx, edits: [{ op: "approveEntry", entryId: "shift", actor: "lead" }] },
    (input, page) => {
      const next = kit.apply({ ctx, state, baseTx: state.tx, edits: input.edits });
      return { diff: next.diff, audit: audit(page, next.state) };
    }),
  "mayotray.timesheets.summarizePeriod": fixture({ period }, (input, page) => {
    const { workers, ptoBalances, flags } = kit.summarizePeriod({ state, period: input.period });
    return { workers: page(workers), ptoBalances: page(ptoBalances), flags: page(flags) };
  }),
  "mayotray.timesheets.jobCostSummary": fixture({ period }, (input, page) => {
    const { jobs, movements } = kit.jobCostSummary({ state, period: input.period });
    return { jobs: page(jobs), movements: page(movements) };
  }),
};
