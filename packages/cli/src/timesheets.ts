import { createTimesheets, timesheetsWasmUrl, type Edit, type Snapshot } from "@mayotray/timesheets";
import { contextAt, digest, json, preview, requireDomain, wasm, type Options, type Report } from "./contract.js";

export function timesheets(state: Snapshot, args: Options): Report {
  const kit = createTimesheets({ wasm: wasm(timesheetsWasmUrl) });
  const { workers, flags, ptoBalances } = kit.summarizePeriod({ state });
  const counts = { events: state.events.length, workers: workers.length, flags: flags.length, balances: ptoBalances.length };
  const base = { summary: `timesheets · tx ${state.tx}`, digest: digest(state), counts };
  if (args.verb === "inspect") return { ...base, items: workers };
  if (args.verb === "audit") {
    return { ...base, items: flags, ...(flags.some(f => f.code !== "MealDeducted") && { severity: "error" }) };
  }
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => timesheets(next, { ...args, verb: "audit" }), next.events.slice(state.events.length));
  }
  const target = args.target!;
  const ids = new Set(state.events.flatMap(e => "entry" in e && e.entry.workerId === target ? [e.entry.id] : []));
  const trace = state.events.filter(e => "entry" in e ? ids.has(e.entry.id) : "entryId" in e ? ids.has(e.entryId) :
    "entryIds" in e ? e.entryIds.some(id => ids.has(id)) :
    "workerId" in e && e.workerId === target);
  requireDomain(trace.length, "Unknown worker");
  if (args.verb === "trace") return { ...base, items: trace };
  const codes = new Set(trace.flatMap(e => "entry" in e ? [e.entry.costCode] : []));
  return { ...base, items: kit.jobCostSummary({ state }).jobs.filter(job => codes.has(job.costCode)) };
}
