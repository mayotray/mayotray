import { createMarkdown } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createMarkdown({ wasm: loadMarkdownWasm() });
const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: durableFixtures.markdown.edits() });
const snapshot = { kind: "snapshot", snapshot: state };
const raw = "| Detail | Link |\n| --- | --- |\n| Total | [report](https://example.org/) |\n";

function page(items, { source, skip, limit }) {
  const rows = items.slice(skip, skip + limit);
  return { ...(source.kind === "snapshot" && { tx: source.snapshot.tx }), rows, total: items.length, omitted: items.length - rows.length };
}
function audit(state) {
  kit.validate({ state });
  return { tx: state.tx, clean: true };
}
const fixture = (fields, project) => () => {
  const input = { source: snapshot, limit: 2, skip: 0, ...fields };
  return [{ input, output: project(input) }];
};
const projection = project => () => [snapshot, raw].map(source => {
  const input = { source, limit: 2, skip: 0 };
  const request = typeof source === "string" ? { source } : { state: source.snapshot };
  return { input, output: project(request, input) };
});
const blocks = op => projection((request, input) => {
  const { frontmatter, blocks } = kit[op](request);
  return { frontmatter, ...page(blocks, input) };
});

export const fixtures = {
  "mayotray.markdown.inspect": fixture({}, input => page(state.sections, input)),
  "mayotray.markdown.audit": fixture({}, () => audit(state)),
  "mayotray.markdown.trace": fixture({ slug: "review" }, input => page(state.sections, input)),
  "mayotray.markdown.impact": fixture({ slug: "plan" }, input => page([...state.sections.slice(1), ...state.tasks], input)),
  "mayotray.markdown.preview": fixture({ ctx, edits: [{ op: "toggleTask", taskIndex: state.tasks[0].taskIndex }] }, input => {
    const next = kit.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: input.edits });
    return { diff: next.diff, audit: audit(next.state) };
  }),
  "mayotray.markdown.parse": blocks("parse"),
  "mayotray.markdown.ast": blocks("ast"),
  "mayotray.markdown.extract": projection((request, input) => page([kit.extract(request)], input)),
  "mayotray.markdown.renderHtml": projection((request, input) =>
    page([{ mediaType: "text/html", html: kit.renderHtml(request) }], input)),
  "mayotray.markdown.renderMarkdown": projection((request, input) =>
    page([{ mediaType: "text/markdown", markdown: kit.renderMarkdown(request) }], input)),
};
