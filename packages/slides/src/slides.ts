import type { Ctx, Tx } from "@mayotray/host";
import { normalizeFindingsReport } from "@mayotray/host";
import { openEngine, SlidesError } from "./engine.js";
import { check, explanation, fields, findings, inverseEdits, kitId, mutationDiff, overflows, snapshot, strings, tx } from "./protocol.js";
import type {
  DiagnosticPreview, Edit, Explanation, Finding, Mutation, MutationDiff, Preview, SlidesOptions, SlidesSelectorKey, SlotEdit,
  SlotMutation, SlotPreview, Snapshot,
} from "./types.js";

export const slidesWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_slides.wasm", import.meta.url); } catch { return undefined; }
})();

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Draft<E extends Edit = Edit> = StateInput & { ctx: Ctx; edits: readonly E[] };
type Query = StateInput & { target: SlidesSelectorKey };
const capabilities = [
  "apply", "audit", "diffRevisions", "fork", "impact", "init", "renderDeckSvg", "renderSlideSvg", "trace", "transition", "validate",
] as const;

export function createSlides(options: SlidesOptions) {
  const { info, call } = openEngine<typeof kitId, typeof capabilities[number] | "undo" | "preview" | "findings">(
    options, kitId, capabilities, SlidesError,
  );

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function validate(input: StateInput) {
    const value = call("validate", input);
    check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
    if (!snapshot(input.state)) throw new SlidesError("InvalidRequest");
    return { tx: value.tx };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check((fields(value, "state", "diff") || op === "apply" && fields(value, "state", "diff", "inverseEdits")) &&
      snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    const result: Mutation = { state: value.state, diff: value.diff };
    if (op === "apply" && (input.state.slides.some(s => s.flow) || value.state.slides.some(s => s.flow))) {
      check(inverseEdits(value.inverseEdits) && value.inverseEdits.length > 0);
      return { ...result, inverseEdits: value.inverseEdits };
    }
    check(fields(value, "state", "diff"));
    return result;
  }

  function audit(input: StateInput): Finding[] {
    const value = call("audit", input);
    check(findings(value));
    return value;
  }

  function apply(input: Draft<SlotEdit> & { baseTx: Tx }): SlotMutation;
  function apply(input: Draft & { baseTx: Tx }): Mutation;
  function apply(input: Draft & { baseTx: Tx }): Mutation {
    return mutate("apply", input);
  }

  function preview(input: Draft & { diagnostics: true }): DiagnosticPreview;
  function preview(input: Draft<SlotEdit>): SlotPreview;
  function preview(input: Draft): Preview;
  function preview(input: Draft & { diagnostics?: true }): Preview | DiagnosticPreview {
    if (fields(input, "state", "ctx", "edits", "diagnostics") &&
        Object.getOwnPropertyDescriptor(input, "diagnostics")?.value === true) {
      if (!info().capabilities.includes("preview")) throw new SlidesError("UnsupportedVersion");
      const value = call("preview", { state: input.state, ctx: input.ctx, edits: input.edits });
      check(fields(value, "audit", "diff", "overflows") && findings(value.audit) && overflows(value.overflows) &&
        mutationDiff(value.diff) && value.diff.baseTx === input.state.tx && BigInt(value.diff.tx) === BigInt(input.state.tx) + 1n);
      return { diff: value.diff, audit: value.audit, overflows: value.overflows };
    }
    if (!fields(input, "state", "ctx", "edits") || !input.state) throw new SlidesError("InvalidRequest");
    const result = apply({ ...input, baseTx: input.state.tx });
    const auditResult = audit({ state: result.state });
    return result.inverseEdits ? { ...result, audit: auditResult } : { diff: result.diff, audit: auditResult };
  }

  function explain(op: "trace" | "impact", input: Query): Explanation {
    const value = call(op, input);
    check(explanation(value) && value.target === input.target);
    return value;
  }

  return {
    info,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate,
    fork: (input: StateInput) => genesis("fork", input),
    apply,
    undo(input: StateInput & { inverseEdits: readonly Edit[] }) {
      if (!info().capabilities.includes("undo")) throw new SlidesError("UnsupportedVersion");
      if (!fields(input, "state", "inverseEdits")) throw new SlidesError("InvalidRequest");
      const value = call("undo", { state: input.state, edits: input.inverseEdits });
      check(fields(value, "state") && snapshot(value.state) && BigInt(value.state.tx) + 1n === BigInt(input.state.tx));
      return { state: value.state };
    },
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    diffRevisions(input: { before: Snapshot; after: Snapshot }): MutationDiff {
      const value = call("diffRevisions", input);
      check(mutationDiff(value) && value.baseTx === input.before.tx && value.tx === input.after.tx);
      return value;
    },
    renderSlideSvg(input: StateInput & { slideId: string }): string {
      const value = call("renderSlideSvg", input);
      check(typeof value === "string");
      return value;
    },
    renderDeckSvg(input: StateInput): string[] {
      const value = call("renderDeckSvg", input);
      check(strings(value));
      return value;
    },
    inspect(input: StateInput) {
      validate(input);
      const { deck, slides, slots, tx } = input.state;
      return {
        tx, title: deck.title, width: deck.width, height: deck.height, slides: slides.length,
        elements: slides.reduce((count, slide) => count + slide.elements.length, 0),
        masters: deck.masters.length, layouts: deck.layouts.length, theme: deck.theme.length, slots: slots.length,
      };
    },
    audit,
    findings(input: StateInput) {
      return normalizeFindingsReport(call("findings", input), kitId);
    },
    trace: (input: Query) => explain("trace", input),
    impact: (input: Query) => explain("impact", input),
    preview,
  };
}

export type SlidesClient = ReturnType<typeof createSlides>;
export type SlidesInfo = ReturnType<SlidesClient["info"]>;
