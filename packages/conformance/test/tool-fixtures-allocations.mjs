import { createAllocations } from "@mayotray/allocations";
import { loadAllocationsWasm } from "@mayotray/allocations/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createAllocations({ wasm: loadAllocationsWasm() });
const [create] = durableFixtures.allocations.edits();
const { scheduleId } = create;
const post = periodId => ({ op: "markPosted", scheduleId, periodId });
const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [create, post("p1")] });
kit.validate({ state });

const fixture = (fields, project) => () => {
  const input = { source: { kind: "snapshot", snapshot: state }, limit: 2, skip: 0, ...fields };
  return [{ input, output: project(input) }];
};
function page(items, { skip, limit }) {
  const rows = items.slice(skip, skip + limit);
  return { tx: state.tx, rows, total: items.length, omitted: items.length - rows.length };
}
function audit(state) {
  kit.validate({ state });
  return { tx: state.tx, clean: true };
}

export const fixtures = {
  "mayotray.allocations.inspect": fixture({}, input => page(state.schedules.map(s => ({
    scheduleId: s.scheduleId, currency: s.currency, revisions: s.revisions.length, terminated: !!s.termination,
  })), input)),
  "mayotray.allocations.audit": fixture({}, () => audit(state)),
  "mayotray.allocations.trace": fixture({ scheduleId }, input => {
    const record = state.schedules.find(s => s.scheduleId === input.scheduleId);
    const rows = record.revisions.flatMap(({ periods, plan, postedCount }, index) =>
      periods.map(period => ({ revision: index + 1, plan, postedCount, period })));
    if (record.termination) rows.push({ termination: record.termination });
    return page(rows, input);
  }),
  "mayotray.allocations.impact": fixture({ scheduleId }, input => {
    const { periods } = kit.getSchedule({ state, scheduleId: input.scheduleId });
    return page(periods.filter(period => !period.posted), input);
  }),
  "mayotray.allocations.preview": fixture({ ctx, edits: [post("p2")] }, input => {
    const next = kit.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: input.edits });
    return { diff: next.diff, audit: audit(next.state) };
  }),
  "mayotray.allocations.getSchedule": fixture({ scheduleId }, input => {
    const schedule = kit.getSchedule({ state, scheduleId: input.scheduleId });
    const { rows, ...counts } = page(schedule.periods, input);
    return { ...counts, schedule: { ...schedule, periods: rows } };
  }),
  "mayotray.allocations.toLedgerPostings": fixture({ scheduleId, periodId: "p1" }, input =>
    page(kit.toLedgerPostings({ state, scheduleId: input.scheduleId, periodId: input.periodId }), input)),
};
