import type { Ctx, Tx } from "@mayotray/host";
import { openEngine, SlidesError } from "./engine.js";
import { check, explanation, fields, findings, kitId, mutationDiff, snapshot, strings, tx } from "./protocol.js";
import type {
  Edit, Explanation, Finding, Mutation, MutationDiff, SlidesOptions, SlidesSelectorKey, Snapshot,
} from "./types.js";

export const slidesWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_slides.wasm", import.meta.url); } catch { return undefined; }
})();

type StateInput = { state: Snapshot };
type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
type Query = StateInput & { target: SlidesSelectorKey };
const capabilities = [
  "apply", "audit", "diffRevisions", "fork", "impact", "init", "renderDeckSvg", "renderSlideSvg", "trace", "transition", "validate",
] as const;

export function createSlides(options: SlidesOptions) {
  const { info, call } = openEngine(options, kitId, capabilities, SlidesError);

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
    check(fields(value, "state", "diff") && snapshot(value.state) && mutationDiff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  function audit(input: StateInput): Finding[] {
    const value = call("audit", input);
    check(findings(value));
    return value;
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
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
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
    trace: (input: Query) => explain("trace", input),
    impact: (input: Query) => explain("impact", input),
    preview(input: StateInput & { ctx: Ctx; edits: readonly Edit[] }) {
      if (!fields(input, "state", "ctx", "edits") || !input.state) throw new SlidesError("InvalidRequest");
      const { state, diff } = mutate("apply", { ...input, baseTx: input.state.tx });
      return { diff, audit: audit({ state }) };
    },
  };
}

export type SlidesClient = ReturnType<typeof createSlides>;
export type SlidesInfo = ReturnType<SlidesClient["info"]>;
