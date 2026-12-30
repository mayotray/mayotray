import { createReconcile, reconcileWasmUrl, type Edit, type Snapshot } from "@mayotray/reconcile";
import { contextAt, digest, json, preview, requireDomain, wasm, type Options, type Report } from "./contract.js";

export function reconcile(state: Snapshot, args: Options): Report {
  const kit = createReconcile({ wasm: wasm(reconcileWasmUrl) });
  kit.validate({ state });
  const open = state.items.filter(row => row.openAmountMinor !== "0");
  const counts = { items: state.items.length, events: state.events.length, open: open.length };
  const base = { summary: `reconcile · tx ${state.tx}`, digest: digest(state), counts };
  if (args.verb === "inspect") return { ...base, items: [...state.items] };
  if (args.verb === "audit") return { ...base, items: open, ...(open.length && { severity: "error" }) };
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => reconcile(next, { ...args, verb: "audit" }), next.events.slice(state.events.length));
  }
  const target = args.target!;
  requireDomain(state.items.some(row => row.item.id === target), "Unknown reconciliation item");
  const ids = new Set<string>();
  const related = new Set([target]);
  const events = state.events.filter(event => {
    if (event.action === "unmatch") return ids.has(event.clearingId);
    if (event.action === "closePeriod") {
      return [...event.certificate.exceptions, ...event.certificate.inTransit].some(row => row.itemId === target);
    }
    const entries = [...event.group.leftAllocations, ...event.group.rightAllocations];
    if (!entries.some(row => row.itemId === target)) return false;
    ids.add(event.group.id);
    for (const row of entries) related.add(row.itemId);
    return true;
  });
  const items = args.verb === "trace" ? events : state.items.filter(row => related.has(row.item.id));
  return { ...base, items };
}
