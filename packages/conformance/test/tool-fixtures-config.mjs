import { ConfigError, createConfig } from "@mayotray/config";
import { loadConfigWasm } from "@mayotray/config/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const enumId = "org.Role";
const role = "reports.role";
const margin = "finance.margin_bps";
const setRole = member => ({
  op: "set", assignment: { layer: "org", key: role, value: { kind: "enum_ref", enumId, member } },
});
const override = {
  op: "set", assignment: { layer: "app", key: margin, value: { kind: "decimal_bps", value: "1500" } },
};
const request = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, limit: 2, skip: 0, ...fields });
const page = (items, { limit, skip }, key = "rows") => {
  const rows = items.slice(skip, skip + limit);
  return { [key]: rows, total: items.length, omitted: items.length - rows.length };
};
const audit = (tx, findings, input) => ({
  tx, clean: !findings.some(finding => finding.severity === "error"), ...page(findings, input, "findings"),
});

let cached;
function setup() {
  if (cached) return cached;
  const sdk = createConfig({ wasm: loadConfigWasm() });
  const { state } = sdk.apply({
    ...sdk.init({ ctx }), baseTx: "0", ctx,
    edits: [
      { op: "setEnum", vocabulary: { layer: "org", id: enumId, members: [
        { name: "CFO", status: "active" }, { name: "Rep", status: "deprecated" },
      ] } },
      { op: "setKey", schema: { key: role, type: "enum_ref", enumId } },
      { op: "setKey", schema: { key: margin, type: "decimal_bps", min: "0", max: "10000" } },
      { op: "setKey", schema: { key: "billing.key", type: "secret_ref" } },
      setRole("CFO"),
      { op: "set", assignment: { layer: "global", key: margin, value: { kind: "decimal_bps", value: "1000" } } },
      { op: "set", assignment: { layer: "org", key: margin, value: { kind: "decimal_bps", value: "2000" }, sealed: true } },
      { op: "set", assignment: { layer: "org", key: "billing.key", value: { kind: "secret_ref", key: "payment_key", scope: "billing" } } },
    ],
  });
  return cached = { sdk, state };
}

export const fixtures = {
  "mayotray.config.inspect": () => {
    const { sdk, state } = setup();
    const input = request(state);
    const rows = state.keys.map(({ key, type }) => ({ key, type }));
    return [{ input, output: { ...sdk.inspect({ state }), ...page(rows, input) } }];
  },
  "mayotray.config.audit": () => {
    const { sdk, state } = setup();
    const deprecated = sdk.apply({ state, baseTx: state.tx, ctx, edits: [setRole("Rep")] });
    return [state, deprecated.state].map(candidate => {
      const input = request(candidate);
      return { input, output: audit(candidate.tx, sdk.audit({ state: candidate }), input) };
    });
  },
  "mayotray.config.trace": () => {
    const { sdk, state } = setup();
    return [margin, "billing.key"].map(key => {
      const input = request(state, { key });
      const { steps, effective } = sdk.trace({ state, key });
      return { input, output: { tx: state.tx, key, effective, ...page(steps, input, "steps") } };
    });
  },
  "mayotray.config.impact": () => {
    const { sdk, state } = setup();
    return [override, { op: "removeEnum", layer: "org", id: enumId }].map(edit => {
      const input = request(state, { edits: [edit] });
      const { keys, conflicts, selectors } = sdk.impact({ state, edits: input.edits });
      return { input, output: {
        tx: state.tx, keys: page(keys, input), conflicts: page(conflicts, input), selectors: page(selectors, input),
      } };
    });
  },
  "mayotray.config.preview": () => {
    const { sdk, state } = setup();
    return [{ op: "unset", layer: "org", key: margin }, setRole("Rep"), override].map(edit => {
      const input = request(state, { ctx, edits: [edit] });
      const { diff, audit: findings } = sdk.preview({ state, ctx, edits: input.edits });
      return { input, output: { tx: diff.tx, diff, audit: audit(diff.tx, findings, input) } };
    });
  },
  "mayotray.config.resolveEnumMember": () => {
    const { sdk, state } = setup();
    return ["CFO", "Rep", "Unknown"].map(member => {
      const input = request(state, { enumId, member });
      try {
        const row = sdk.resolveEnumMember({ state, enumId, member });
        return { input, output: { tx: state.tx, ...page([row], input) } };
      } catch (error) {
        if (!(error instanceof ConfigError) || member !== "Unknown") throw error;
        return { input, output: { tx: state.tx, refusal: { code: error.code } } };
      }
    });
  },
};
