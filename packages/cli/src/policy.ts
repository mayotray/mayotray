import { createPolicy, PolicyError, policyWasmUrl, type Edit, type Request, type Snapshot } from "@mayotray/policy";
import { context, digest, json, preview, requireInput, wasm, type Options, type Report } from "./contract.js";

function batch(input: string): Request[] {
  const data = json(input);
  requireInput(Object.keys(data).length === 1 && Array.isArray(data.requests), "Expected {requests:[...]}");
  return data.requests;
}

export function policy(state: Snapshot, args: Options): Report {
  const kit = createPolicy({ wasm: wasm(policyWasmUrl) });
  if (args.verb === "inspect") {
    const { tx, enums, attributes, permit, forbid, requireApproval } = kit.inspect({ state });
    return { summary: `policy · tx ${tx}`, digest: digest(state),
      counts: { enums: enums.length, attributes: attributes.length, permit, forbid, requireApproval },
      items: [...enums.map(e => ({ kind: "enum", ...e })), ...attributes.map(a => ({ kind: "attribute", ...a }))] };
  }
  function audit({ tx, findings }: ReturnType<typeof kit.audit>, hash: string | null): Report {
    return { summary: `policy · tx ${tx}`, digest: hash, items: [...findings],
      counts: { findings: findings.length }, ...(findings.length && { severity: "error" }) };
  }
  if (args.verb === "audit") return audit(kit.audit({ state }), digest(state));
  if (args.verb === "trace") {
    const { steps, ...proof } = kit.trace({ state, request: json(args.target!) as Request });
    const rejected = proof.decision === "deny" && proof.reason !== "Forbid" && proof.reason !== "DefaultDeny";
    return { summary: `policy · ${proof.decision} · ${proof.reason}`, digest: digest(state), items: [proof, ...steps],
      counts: { steps: steps.length, errors: proof.errors.length }, ...(rejected && { severity: "error" }) };
  }
  requireInput(args.set, "Policy impact requires --set EDIT_JSON");
  const input = { state, ctx: context, edits: [json(args.set) as Edit] };
  if (args.verb === "impact") {
    const requests = batch(args.target!);
    const { tx, flips } = kit.impact({ ...input, requests });
    return { summary: `policy · decision changes from tx ${tx}`, digest: digest(state), items: [...flips],
      counts: { requests: requests.length, flips: flips.length } };
  }
  const { diff, audit: result, flips } = kit.preview({ ...input, requests: args.query ? batch(args.query) : [] });
  return preview(state, diff, () => {
    let hash = null;
    try {
      hash = digest(kit.apply({ ...input, baseTx: state.tx }).state);
    } catch (error) {
      if (!(error instanceof PolicyError && result.findings.some(f => f.code === error.code))) throw error;
    }
    return audit(result, hash);
  }, [...flips]);
}
