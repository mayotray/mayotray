import { createEmulate, emulateWasmUrl, type Edit, type Finding, type Snapshot } from "@mayotray/emulate";
import { digest, json, preview, wasm, type Options, type Report } from "./contract.js";

function audit(state: Snapshot, findings: readonly Finding[]): Report {
  return { summary: `emulate · tx ${state.tx}`, digest: digest(state), items: [...findings],
    counts: { findings: findings.length }, ...(findings.length && { severity: "error" }) };
}

export function emulate(state: Snapshot, args: Options): Report {
  const kit = createEmulate({ wasm: wasm(emulateWasmUrl) });
  if (args.verb === "inspect") {
    const { tx, ...counts } = kit.inspect({ state });
    return { summary: `emulate · tx ${tx}`, digest: digest(state), counts };
  }
  if (args.verb === "audit") return audit(state, kit.audit({ state }));
  if (args.verb === "preview") {
    const edits = [json(args.set!) as Edit];
    const candidate = kit.preview({ state, ctx: state.ctx, edits });
    const { response, events, trace: lines, diff } = candidate;
    const report = preview(state, diff, () => audit(candidate.state, candidate.audit), [
      { response }, ...events.map(event => ({ event })), ...lines.map(trace => ({ trace })),
    ]);
    if (response.status >= 400) return { ...report, severity: "error", summary: `${report.summary} · HTTP ${response.status}` };
    return report;
  }
  const target = args.target!;
  const base = { summary: `emulate · ${args.verb} · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "trace") {
    const lines = target.trimStart().startsWith("{")
      ? kit.trace({ state, ctx: state.ctx, edit: json(target) as Edit }) : kit.trace({ state, target });
    return { ...base, items: lines.map(trace => ({ trace })) };
  }
  const { routes, collections, subscriptions, selectors } = kit.impact({ state, target });
  return { ...base, counts: { routes: routes.length, collections: collections.length,
    subscriptions: subscriptions.length, selectors: selectors.length }, items: [
    ...routes.map(route => ({ route })), ...collections.map(collection => ({ collection })),
    ...subscriptions.map(subscription => ({ subscription })), ...selectors.map(selector => ({ selector })),
  ] };
}
