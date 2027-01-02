import type { Clock, ClockRequest, createDurableTimeTravel } from "@mayotray/timetravel";
import { context, digest, json, preview, requireDomain, requireInput, type Options, type Report } from "./contract.js";

type Kit = ReturnType<typeof createDurableTimeTravel>["kit"];

export function timetravel(state: Clock, args: Options, kit: Kit): Report {
  requireInput(args.verb !== "impact", "TimeTravel does not record dependents; use preview");
  function audit(current: Clock) {
    kit.validate({ state: current });
    return { summary: `timetravel · step ${current.step}`, digest: digest(current) };
  }
  const base = audit(state);
  if (args.verb === "audit") return base;
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.step, ctx: context,
      edits: [json(args.set!) as Omit<ClockRequest, "requestId" | "expectedStep">] });
    return { ...preview({ engine: "mayotray.timetravel/1" }, diff, () => audit(next)), digest: base.digest };
  }
  if (args.verb === "inspect") return { ...base, items: [state] };
  requireDomain(args.target === state.runId || args.target === state.clockId, "Unknown clock or run");
  const { parent, ...clock } = state;
  return { ...base, items: [{ kind: "clock", ...clock }, ...(parent ? [{ kind: "parent", ...parent }] : [])] };
}
