import { createHash } from "node:crypto";
import { canonical } from "@mayotray/host";
import { createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const bounds = { x: 457200, y: 457200, width: 5486400, height: 914400 };
const headline = {
  id: "headline", bounds,
  content: { kind: "text_box", textAlign: "left", runs: [{ text: "Quarterly review" }] },
};
const cover = { id: "cover", elements: [headline] };
const offCanvas = { ...cover, elements: [{ ...headline, bounds: { ...bounds, x: -457200 } }] };
const ref = (kind, content) => `${kind}:sha256:${createHash("sha256").update(content).digest("hex")}`;
const page = { limit: 1, skip: 0 };
const request = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, ...page, ...fields });
const measure = (items, { limit, skip }, key = "rows") => {
  const rows = items.slice(skip, skip + limit);
  return { [key]: rows, total: items.length, omitted: items.length - rows.length };
};
const apply = (sdk, state, edits) => sdk.apply({ state, baseTx: state.tx, ctx, edits });
const audit = (sdk, state, input) => {
  const findings = sdk.audit({ state });
  return { tx: state.tx, clean: !findings.length, ...measure(findings, input, "findings") };
};

let cached;
function setup() {
  if (cached) return cached;
  const sdk = createSlides({ wasm: loadSlidesWasm() });
  const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
  const { state } = apply(sdk, sdk.init({ ctx }).state, [
    { op: "setDeck", deck: { title: "Quarterly" }, slides: [cover, { id: "appendix" }] },
  ]);
  return cached = { sdk, codec, state };
}

function explain(verb, target) {
  const { sdk, state } = setup();
  const input = request(state, { target });
  const result = sdk[verb]({ state, target });
  return [{ input, output: { tx: state.tx, target: result.target, ...measure(result.selectors, input, "selectors") } }];
}

export const fixtures = {
  "mayotray.slides.inspect": () => {
    const { sdk, state } = setup();
    const input = request(state);
    const rows = state.slides.map(({ id, layoutId, hidden, elements }) => ({ id, layoutId, hidden, elements: elements.length }));
    return [{ input, output: { ...sdk.inspect({ state }), ...measure(rows, input) } }];
  },
  "mayotray.slides.audit": () => {
    const { sdk, state } = setup();
    return [state, apply(sdk, state, [{ op: "setSlide", slide: offCanvas }]).state].map(candidate => {
      const input = request(candidate);
      return { input, output: audit(sdk, candidate, input) };
    });
  },
  "mayotray.slides.trace": () => explain("trace", "element/headline"),
  "mayotray.slides.impact": () => explain("impact", "slide/cover"),
  "mayotray.slides.preview": () => {
    const { sdk, state } = setup();
    const examples = [offCanvas, { id: "appendix", notes: "Discuss next quarter." }].map(slide => {
      const input = request(state, { ctx, edits: [{ op: "setSlide", slide }] });
      const candidate = apply(sdk, state, input.edits);
      return { input, output: { tx: candidate.state.tx, diff: candidate.diff, audit: audit(sdk, candidate.state, input) } };
    });
    const draft = apply(sdk, state, [{ op: "setSlide", slide: {
      id: "cover", flow: { bounds }, elements: [{ ...headline, slot: { id: "title" } }],
    } }]);
    const edits = [{ op: "setSlot", slideId: "cover", slotId: "title", content: {
      kind: "text_box", textAlign: "left", runs: [{ text: "W".repeat(40) }],
    } }];
    const input = request(draft.state, { ctx, edits, diagnostics: true });
    const { diff, audit: findings, overflows } = sdk.preview({ state: draft.state, ctx, edits, diagnostics: true });
    const auditResult = { tx: diff.tx, clean: !findings.length, ...measure(findings, input, "findings") };
    return [...examples, { input, output: { tx: diff.tx, diff, audit: auditResult, overflows } }];
  },
  "mayotray.slides.renderSlideSvg": () => {
    const { sdk, state } = setup();
    const input = request(state, { slideId: "cover" });
    const svg = sdk.renderSlideSvg({ state, slideId: input.slideId });
    const row = { slideId: input.slideId, mediaType: "image/svg+xml", svgRef: ref("svg", svg) };
    return [{ input, output: { tx: state.tx, ...measure([row], input) } }];
  },
  "mayotray.slides.renderDeckSvg": () => {
    const { sdk, state } = setup();
    const input = request(state, { skip: 1 });
    const rows = sdk.renderDeckSvg({ state }).map((svg, index) => ({ index, mediaType: "image/svg+xml", svgRef: ref("svg", svg) }));
    return [{ input, output: { tx: state.tx, ...measure(rows, input) } }];
  },
  "mayotray.slides.pptx.importPptx": () => {
    const { codec, state } = setup();
    const { bytes } = codec.export(state);
    return [{}, { partial: true }].map(options => {
      const input = { bytesRef: ref("pptx", bytes), ...options, ...page };
      const { snapshot, losses } = codec.import(bytes, options);
      return { input, output: { snapshotRef: ref("snapshot", canonical(snapshot)), ...measure(losses, input, "losses") } };
    });
  },
  "mayotray.slides.pptx.exportPptx": () => {
    const { codec, state } = setup();
    const input = request(state);
    const { bytes, losses } = codec.export(state);
    return [{ input, output: { bytesRef: ref("pptx", bytes), ...measure(losses, input, "losses") } }];
  },
};
