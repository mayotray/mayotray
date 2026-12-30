import { createSchedule } from "@mayotray/schedule";
import { loadScheduleWasm } from "@mayotray/schedule/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createSchedule({ wasm: loadScheduleWasm() });
const edits = durableFixtures.schedule.edits();
const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [
  ...edits,
  { op: "upsertJob", job: { ...edits[1].job, id: "check", dueMs: 40, predecessors: [{ jobId: "fit", lagMs: 0 }] } },
] });
const request = extra => ({ source: { kind: "snapshot", snapshot: state }, limit: 32, skip: 0, ...extra });
const page = (rows, { skip, limit }) => {
  const items = rows.slice(skip, skip + limit);
  return { items, omitted: rows.length - items.length };
};
const outcomes = plan => [...plan.assignments, ...plan.unscheduled];
function audit(state, input) {
  const plan = kit.solve({ state });
  const issues = [...plan.assignments.filter(a => a.latenessMs > 0), ...plan.unscheduled];
  return { tx: state.tx, clean: !issues.length, ...page(issues, input) };
}
const fixture = (extra, run) => () => {
  const input = request(extra);
  return [{ input, output: run(input) }];
};
const disruption = (extra, run) => fixture(extra, input => {
  const result = run({ state, ...extra });
  return { tx: state.tx, unaffectedCount: result.unaffectedCount,
    ...page([...result.movedJobs, ...result.newlyScheduled, ...result.newlyUnscheduled], input) };
});

export const fixtures = {
  "mayotray.schedule.inspect": fixture({}, input => ({
    tx: state.tx, jobs: state.jobs.length, resources: state.resources.length,
    ...page(state.jobs.map(({ id, durationMs }) => ({ id, durationMs })), input),
  })),
  "mayotray.schedule.audit": fixture({}, input => audit(state, input)),
  "mayotray.schedule.trace": fixture({ jobId: "check" }, input => ({
    tx: state.tx, predecessors: state.jobs.find(j => j.id === input.jobId).predecessors,
    ...page(outcomes(kit.solve({ state })).filter(a => a.jobId === input.jobId), input),
  })),
  "mayotray.schedule.impact": fixture({ jobId: "fit", deltaMs: 5 }, input => {
    const { movedJobs, newlyScheduled, newlyUnscheduled } = kit.whatIfDelay({ state, jobId: input.jobId, deltaMs: input.deltaMs });
    return { tx: state.tx, ...page([...movedJobs, ...newlyScheduled, ...newlyUnscheduled], input) };
  }),
  "mayotray.schedule.preview": fixture({ edits: [{ op: "deleteResource", id: "crew" }] }, input => {
    const next = kit.apply({ state, ctx, baseTx: state.tx, edits: input.edits });
    return { tx: next.state.tx, diff: next.diff, audit: audit(next.state, input) };
  }),
  "mayotray.schedule.solve": fixture({}, input => {
    const plan = kit.solve({ state });
    return { tx: state.tx, makespanMs: plan.makespanMs, totalLatenessMs: plan.totalLatenessMs,
      resourceUtilizationBps: plan.resourceUtilizationBps, ...page(outcomes(plan), input) };
  }),
  "mayotray.schedule.whatIfDelay": disruption({ jobId: "fit", deltaMs: 5 }, kit.whatIfDelay),
  "mayotray.schedule.whatIfOutage": disruption({ resourceId: "crew", startMs: 15, endMs: 95 }, kit.whatIfOutage),
};
