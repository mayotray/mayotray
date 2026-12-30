import { createQueue, queueWasmUrl, type Edit, type Snapshot } from "@mayotray/queue";
import { contextAt, digest, json, preview, requireDomain, wasm, type Options, type Report } from "./contract.js";

export function queue(state: Snapshot, args: Options): Report {
  const kit = createQueue({ wasm: wasm(queueWasmUrl) });
  kit.validate({ state });
  const asOfMs = args.time ?? Math.max(Number(state.ctx.clockMs), ...state.items.map(row =>
    row.closedAtMs ?? Math.max(row.firstResponseAtMs ?? row.openedAtMs, row.assignedAtMs ?? row.openedAtMs,
      row.reassignedAtMs ?? row.openedAtMs,
      ...row.pauses.map(p => p.endMs ?? p.startMs))));
  const base = { summary: `queue · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time, state.ctx),
      edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => queue(next, { ...args, verb: "audit" }));
  }
  const { clocks, depth, agents, firstResponse, resolution } = kit.metrics({ state, asOfMs });
  const counts = { items: state.items.length, depth, agents: agents.length, firstResponseBreaches: firstResponse.breached,
    resolutionBreaches: resolution.breached };
  if (args.verb === "inspect") return { ...base, counts, items: agents };
  if (args.verb === "audit") {
    const items = clocks.filter(s => s.firstResponse.breached || s.resolution.breached);
    return { ...base, counts, items, ...(items.length ? { severity: "error" } : {}) };
  }
  if (args.verb === "trace") {
    const row = state.items.find(r => r.item.id === args.target);
    requireDomain(row, "Unknown queue item");
    return { ...base, items: [row, ...clocks.filter(s => s.itemId === row.item.id)] };
  }
  requireDomain(state.policies.some(p => p.id === args.target), "Unknown SLA policy");
  const ids = new Set(state.items.filter(r => r.item.slaPolicyId === args.target).map(r => r.item.id));
  return { ...base, items: clocks.filter(s => ids.has(s.itemId)) };
}
