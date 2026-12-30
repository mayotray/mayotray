import { createSchedule, scheduleWasmUrl, type Edit, type Snapshot } from "@mayotray/schedule";
import { digest, json, preview, requireDomain, wasm, type Options, type Report } from "./contract.js";

export function schedule(state: Snapshot, args: Options): Report {
  const kit = createSchedule({ wasm: wasm(scheduleWasmUrl) });
  function audit(current: Snapshot): Report {
    const { assignments, unscheduled, totalLatenessMs, makespanMs } = kit.solve({ state: current });
    const late = assignments.filter(a => a.latenessMs > 0);
    const counts = { jobs: current.jobs.length, resources: current.resources.length, assigned: assignments.length,
      unscheduled: unscheduled.length, late: late.length, totalLatenessMs, makespanMs };
    const base = { summary: `schedule · tx ${current.tx}`, digest: digest(current), counts };
    if (args.verb === "inspect") return { ...base, items: [...assignments, ...unscheduled] };
    return { ...base, items: [...late, ...unscheduled], ...(late.length || unscheduled.length ? { severity: "error" } : {}) };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: state.ctx, edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const { assignments, unscheduled } = kit.solve({ state });
  const job = state.jobs.find(j => j.id === args.target);
  requireDomain(job, "Unknown schedule job");
  const base = { summary: `schedule · ${job.id}`, digest: digest(state) };
  const result = [...assignments, ...unscheduled];
  if (args.verb === "trace") return { ...base, items: [job, ...result.filter(a => a.jobId === job.id)] };
  const downstream = new Set([job.id]);
  for (const id of downstream) {
    for (const j of state.jobs) if (j.predecessors.some(edge => edge.jobId === id)) downstream.add(j.id);
  }
  return { ...base, items: result.filter(a => a.jobId !== job.id && downstream.has(a.jobId)) };
}
