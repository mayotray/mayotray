import { EngineError, HostError, loadEngine } from "@mayotray/host";
import type { EngineReply } from "@mayotray/host";
import { expect, it, vi } from "vitest";
import { createPolicyKit, PolicyError } from "../src/index.js";
import type { Snapshot } from "../src/index.js";
import { ctx, quote } from "./quote.js";

vi.mock("@mayotray/host", { spy: true });

const state: Snapshot = {
  engine: "mayotray.policy/1", schema: 1, tx: "0",
  vocabulary: { principal: "", action: "", resource: "", enums: [], attributes: [] }, rules: [],
};
const diff = { v: 1, baseTx: "0", tx: "1", changedInputs: [], recomputedDependents: [] };
const wasm = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));

function fixture(reply: EngineReply) {
  const run = vi.fn(() => reply);
  vi.mocked(loadEngine).mockReturnValue({
    info: {
      kit: "mayotray.policy", abi: 1, schema: 1, hooks: [],
      capabilities: ["apply", "audit", "fork", "impact", "init", "inspect", "preview", "trace", "transition", "validate"],
    },
    run,
  });
  return { kit: createPolicyKit({ wasm }), run };
}

it("supplies the preview request batch and rejects attempts to replace the ABI frame", () => {
  const value = { diff, audit: { tx: "1", findings: [] }, flips: [] };
  const { kit, run } = fixture({ v: 1, ok: true, value });
  const input = { state, ctx, edits: [] };
  expect(kit.preview(input)).toEqual(value);
  expect(run).toHaveBeenCalledWith({ ...input, v: 1, op: "preview", requests: [] });
  expect(() => kit.preview({ ...input, op: "apply" } as never)).toThrow(PolicyError);
  expect(() => kit.init({ ctx, names: ["other"] } as never)).toThrow(PolicyError);
  expect(run).toHaveBeenCalledTimes(1);
});

it("refuses malformed conflict details, unknown errors and inconsistent decision evidence", () => {
  for (const reply of [
    { v: 1, ok: false, code: "Conflict", details: { headTx: "01" } },
    { v: 1, ok: false, code: "UnknownError", details: {} },
    { v: 1, ok: false, code: "InvalidRule", details: { unexpected: true } },
    { v: 1, ok: true, value: {
      tx: "0", decision: "allow", reason: "Permit", matchedPermits: ["yes"], matchedApprovals: [],
      matchedForbids: ["no"], steps: [], errors: [], obligations: [],
    } },
  ] as const) {
    const { kit } = fixture(reply);
    expect(() => kit.trace({ state, request: quote })).toThrow(EngineError);
  }
  const { kit } = fixture({ v: 1, ok: false, code: "Conflict", details: { headTx: "1" } });
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [] })).toThrow(expect.objectContaining({
    code: "Conflict", details: { headTx: "1" },
  }));
});

it("rejects nonconsecutive revisions, foreign selectors and invalid sparse rows", () => {
  const value = { state: { ...state, tx: "2" }, diff: { ...diff, tx: "2" } };
  const { kit } = fixture({ v: 1, ok: true, value });
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [] })).toThrow(EngineError);
  const foreign = { element: { named: { namespace: "other", key: "decision" } } };
  expect(kit.validateDiff({ ...diff, recomputedDependents: [foreign] })).toBe(false);
  const rows = kit.toRows(state);
  expect(kit.fromRows(rows.toReversed())).toEqual(state);
  expect(() => kit.fromRows(rows.concat(rows))).toThrow(HostError);
  expect(() => kit.fromRows(rows.slice(1))).toThrow(HostError);
  expect(() => kit.fromRows(rows.map(row => ({ ...row, body: "{" })))).toThrow(HostError);
});
