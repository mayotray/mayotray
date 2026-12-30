import { canonical, compileBuild } from "@mayotray/host";
import { createMarkdown } from "@mayotray/markdown";

export async function publish(wasm) {
  const kit = createMarkdown({ wasm: compileBuild(wasm) });
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const source = "\uFEFF--- \ntitle: Report\nweight: 1.250000000000000000001\nreview: null\nreviewers:\n" +
    "  - 名: Café\n---\t\n# Review\n\n- [ ] Check [[Totals]] and [guide](./guide.md)\n\n" +
    "| Item | Cost |\n| --- | ---: |\n| Café | 12 |\n\n```sh\ncheck\n";
  const draft = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: [{ op: "setMarkdown", source }] });
  const { state, diff } = kit.apply({ state: draft.state, ctx, baseTx: draft.state.tx, edits: [
    { op: "toggleTask", taskIndex: draft.state.tasks[0].taskIndex },
    { op: "setFrontmatterKey", key: "approved", value: true },
    { op: "appendToSection", slug: "review", markdown: "Ready. #ops/release" },
  ] });
  kit.validate({ state });
  const ast = kit.ast({ state });
  const extract = kit.extract({ state });
  const html = kit.renderHtml({ state });
  const markdown = kit.renderMarkdown({ state });
  if (!extract.tasks[0].checked || !extract.frontmatter.approved || extract.frontmatter.review !== null ||
      extract.frontmatter.weight !== "1.250000000000000000001" || extract.frontmatter.reviewers[0][""][0][0] !== "名" ||
      extract.links[1].kind !== "internal" || !html.includes("Café") || !html.endsWith("<p>Ready. #ops/release</p>\n")) {
    throw new Error("Expected the approved report with completed task and table");
  }
  const result = { info: kit.info(), original: kit.parse(source), state, diff, ast, extract, html, markdown };
  const bytes = new TextEncoder().encode(canonical(result));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
