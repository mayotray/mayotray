import { allocationsWasmUrl, createAllocations, type Edit, type Snapshot } from "@mayotray/allocations";
import { contextAt, digest, json, preview, requireDomain, wasm, type Options, type Report, type Row } from "./contract.js";

export function allocations(state: Snapshot, args: Options): Report {
  const kit = createAllocations({ wasm: wasm(allocationsWasmUrl) });
  function audit(current: Snapshot) {
    kit.validate({ state: current });
    const counts = { schedules: current.schedules.length, terminated: current.schedules.filter(s => s.termination).length };
    return { summary: `allocations · tx ${current.tx}`, digest: digest(current), counts };
  }
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const base = audit(state);
  if (args.verb === "audit") return base;
  if (args.verb === "inspect") {
    const items = state.schedules.map(({ scheduleId, currency, revisions, termination }) => ({
      scheduleId, currency, revisions: revisions.length, terminated: !!termination,
    }));
    return { ...base, items };
  }
  const record = state.schedules.find(s => s.scheduleId === args.target);
  requireDomain(record, "Unknown allocation schedule");
  if (args.verb === "trace") {
    const items: Row[] = record.revisions.flatMap(({ periods, plan, postedCount }, index) =>
      periods.map(period => ({ revision: index + 1, plan, postedCount, period })));
    if (record.termination) items.push({ termination: record.termination });
    return { ...base, items };
  }
  const schedule = kit.getSchedule({ state, scheduleId: record.scheduleId });
  return { ...base, items: schedule.periods.filter(period => !period.posted) };
}
