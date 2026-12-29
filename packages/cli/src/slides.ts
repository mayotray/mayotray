import { createSlides, isLayoutOverflow, slidesWasmUrl, type Edit, type SlidesSelectorKey, type Snapshot } from "@mayotray/slides";
import { createPptxCodec } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { context, digest, json, preview, requireInput, wasm, type Options, type Report } from "./contract.js";

export function pptx(bytes: Uint8Array, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "audit", "PPTX supports inspect and audit only");
  const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
  const { snapshot, losses } = codec.import(bytes, { partial: !!args.partial });
  const report = slides(snapshot, args);
  if (losses.length) {
    const { total, categories } = codec.summarizeLosses(losses);
    report.counts = { ...report.counts, losses: total };
    for (const [category, count] of Object.entries(categories)) report.counts[`losses.${category}`] = count;
  }
  return { ...report, losses: [...losses] };
}

export function slides(state: Snapshot, args: Options): Report {
  const kit = createSlides({ wasm: wasm(slidesWasmUrl) });
  if (args.verb === "inspect") {
    const { tx, slides, elements, slots, masters, layouts, theme } = kit.inspect({ state });
    const items = state.slides.map(({ id, layoutId, hidden, elements }) => ({ id, layoutId, hidden, elements: elements.length }));
    return { summary: `slides · tx ${tx}`, digest: digest(state), items, counts: { slides, elements, slots, masters, layouts, theme } };
  }
  if (args.verb === "preview") {
    const value = json(args.set!);
    const edits = (Object.keys(value).length === 1 && Array.isArray(value.edits) ? value.edits : [value]) as Edit[];
    let result;
    try {
      result = kit.apply({ state, baseTx: state.tx, ctx: context, edits });
    } catch (error) {
      if (!isLayoutOverflow(error)) throw error;
      const { diff, audit, overflows } = kit.preview({ state, ctx: context, edits, diagnostics: true });
      return preview(state, diff, () => ({
        summary: "slides · projected layout", digest: null, severity: "error",
        items: [...overflows.map(item => ({ code: "LayoutOverflow", ...item })), ...audit],
        counts: { overflows: overflows.length, findings: audit.length },
      }));
    }
    const { state: next, diff } = result;
    return preview(state, diff, () => slides(next, { ...args, verb: "audit" }), [
      ...diff.changedInputs.map(({ element }) => ({ input: element })),
      ...diff.recomputedDependents.map(({ element }) => ({ dependent: element })),
    ]);
  }
  if (args.verb === "trace" || args.verb === "impact") {
    const { target, selectors } = kit[args.verb]({ state, target: args.target as SlidesSelectorKey });
    return { summary: `slides · ${args.verb} ${target}`, digest: digest(state), items: selectors.map(selector => ({ selector })) };
  }
  const items = kit.audit({ state });
  return { summary: `slides · tx ${state.tx}`, digest: digest(state), items: [...items],
    counts: { findings: items.length }, ...(items.length && { severity: "error" }) };
}
