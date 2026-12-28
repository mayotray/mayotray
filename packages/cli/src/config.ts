import { configWasmUrl, createConfig, type Edit, type Finding, type Snapshot } from "@mayotray/config";
import { context, digest, json, preview, wasm, type Options, type Report } from "./contract.js";

function severity(findings: readonly Finding[]): Pick<Report, "severity"> {
  if (findings.some(item => item.severity === "error")) return { severity: "error" };
  return findings.length ? { severity: "warning" } : {};
}

function audit(tx: string, findings: readonly Finding[], hash: string | null): Report {
  return { summary: `config · tx ${tx}`, digest: hash, items: [...findings],
    counts: { findings: findings.length }, ...severity(findings) };
}

export function config(state: Snapshot, args: Options): Report {
  const kit = createConfig({ wasm: wasm(configWasmUrl) });
  if (args.verb === "inspect") {
    const { tx, ...counts } = kit.inspect({ state });
    return { summary: `config · tx ${tx}`, digest: digest(state), counts,
      items: state.keys.map(({ key, type }) => ({ key, type })) };
  }
  if (args.verb === "trace") {
    const { key, effective, steps } = kit.trace({ state, key: args.target! });
    return { summary: `config · trace ${key}`, digest: digest(state), items: [{ key, effective }, ...steps] };
  }
  if (args.verb === "impact") {
    const { keys, conflicts, selectors } = kit.impact({ state, edits: [json(args.target!) as Edit] });
    return { summary: "config · impact", digest: digest(state), ...severity(conflicts),
      counts: { keys: keys.length, conflicts: conflicts.length, selectors: selectors.length },
      items: [...keys.map(key => ({ key })), ...conflicts.map(conflict => ({ conflict })),
        ...selectors.map(selector => ({ selector }))] };
  }
  if (args.verb === "preview") {
    const request = { state: structuredClone(state), ctx: context, edits: [json(args.set!) as Edit] };
    const { diff, audit: findings } = kit.preview(request);
    const report = audit(diff.tx, findings, null);
    if (report.severity !== "error") report.digest = digest(kit.apply({ ...request, baseTx: state.tx }).state);
    return preview(state, diff, () => report, [...diff.effective]);
  }
  return audit(state.tx, kit.audit({ state }), digest(state));
}
