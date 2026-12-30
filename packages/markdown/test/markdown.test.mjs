import { expect, it } from "vitest";
import { canonical, HostError, run } from "@mayotray/host";
import { createMarkdown, MarkdownError } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const wasm = new WebAssembly.Module(loadMarkdownWasm());
const kit = createMarkdown({ wasm });
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const root = kit.init({ ctx }).state;
const apply = (state, ...edits) => kit.apply({ state, ctx, baseTx: state.tx, edits });
const load = source => apply(root, { op: "setMarkdown", source }).state;
const raw = text => new TextDecoder().decode(run(wasm, new TextEncoder().encode(text)));

it("indexes source bytes (not UTF-16 offsets) and lines across metadata, CRLF and Setext", () => {
  const source = "---\r\ntitle: é\r\n---\r\n# Intro\r\n\r\nIntro!\r\n---\r\n## Intro-1\r\n# Intro\r\n";
  const tree = kit.parse(source);
  expect(tree).toEqual(kit.ast({ source }));
  expect(tree.blocks.map(b => [b.blockIndex, b.startLine, b.endLine, b.depth, b.slug])).toEqual([
    [0, 4, 4, 1, "intro"], [1, 6, 7, 2, "intro-1"], [2, 8, 8, 2, "intro-1-1"], [3, 9, 9, 1, "intro-2"],
  ]);
  expect(tree.blocks.map(b => Buffer.from(source).subarray(b.startByte, b.endByte).toString()))
    .toEqual(["# Intro", "Intro!\r\n---", "## Intro-1", "# Intro"]);
  expect(kit.extract(tree).toc).toEqual(tree.blocks.map(({ blockIndex, depth, slug, text }) => ({ blockIndex, depth, slug, text })));
});

it.each([
  ["Title\n=====\n\n###### End ###", '<h1 id="title">Title</h1>\n<h6 id="end">End</h6>\n'],
  ["###nospace\n\n####### Seven", "<p>###nospace</p>\n<p>####### Seven</p>\n"],
  ["a\nb  \nc\\\nd", "<p>a\nb<br />\nc<br />\nd</p>\n"],
  ["\\*literal\\* and foo_bar_baz", "<p>*literal* and foo_bar_baz</p>\n"],
  ["***x*** and _**y**_ ~~z~~", "<p><em><strong>x</strong></em> and <em><strong>y</strong></em> <del>z</del></p>\n"],
  ["`` a ` *b* `` and `x\ny`", "<p><code>a ` *b*</code> and <code>x y</code></p>\n"],
  ["`no close``", "<p>`no close``</p>\n"],
  ["~~~ js details\n<e>\n~~~", '<pre><code class="language-js">&lt;e&gt;\n</code></pre>\n'],
  ["````\n```\n````", "<pre><code>```\n</code></pre>\n"],
  ["    A\n    B\n\n* * *", "<pre><code>A\nB\n</code></pre>\n<hr />\n"],
  ["> > quoted\n>\n> outer", "<blockquote>\n<blockquote>\n<p>quoted</p>\n</blockquote>\n<p>outer</p>\n</blockquote>\n"],
  ["3. one\n   - two", '<ol start="3">\n<li>one\n<ul>\n<li>two</li>\n</ul>\n</li>\n</ol>\n'],
  ["- one\n\n- two", "<ul>\n<li>\n<p>one</p>\n</li>\n<li>\n<p>two</p>\n</li>\n</ul>\n"],
  ["[go][ref]\n\n[ref]: /guide", '<p><a href="/guide">go</a></p>\n'],
  ['[x](<a b> "hi") ![*alt*](p "map")', '<p><a href="a%20b" title="hi">x</a> <img src="p" alt="alt" title="map" /></p>\n'],
  ["<https://example.org/a?b&c>", '<p><a href="https://example.org/a?b&amp;c">https://example.org/a?b&amp;c</a></p>\n'],
])("renders the safe dialect: %s", (markdown, html) => {
  expect(kit.renderHtml(markdown)).toEqual(html);
});

it("keeps table structure and resolves inline syntax inside escaped, padded and truncated cells", () => {
  const doc = "a | b | c\n:-- | :-: | --:\n`x\\|y` | [[Ref]] | [a](url) | extra\n~~drop~~ | #ok";
  const [table] = kit.parse(doc).blocks;
  expect(table.alignments).toEqual(["left", "center", "right"]);
  expect(table.rows.map(row => row.map(cell => cell.text))).toEqual([
    ["a", "b", "c"], ["x|y", "Ref", "a"], ["drop", "#ok", ""],
  ]);
  expect(kit.extract(doc).links.map(l => l.target)).toEqual(["Ref", "url"]);
  expect(kit.extract(doc).tags).toEqual(["ok"]);
  expect(kit.renderHtml(doc)).toContain('<td align="left"><code>x|y</code></td>');
  expect(kit.renderHtml(doc)).toContain('<td align="right"></td>');
});

it("extracts a graph, task context and text without mining code, headings, URL fragments or escapes for tags", () => {
  const source = [
    "---", "title: Ledger", "active: true", "ids: [5, 8]", "---", "# Plan #heading", "",
    "> - [X] see [[Manual#Tax|rates]] #tax", ">   1. [ ] update [[Rules]]", "",
    "## Next", "", "- [ ] [[Other#Costs]]", "", "[site](https://example.org/#page) ![chart](img.png)",
    "https://example.org/#ignore `#inline` \\#literal \\[[skip]] #tax #follow-up", "",
    "~~~ts details", "#fence [[not a link]]", "~~~", "", "    #indent",
  ].join("\n");
  const projection = kit.extract(source);
  expect(projection.frontmatter).toEqual({ active: true, ids: [5, 8], title: "Ledger" });
  expect(projection.links).toEqual([
    { kind: "wikilink", label: "rates", target: "Manual", heading: "Tax" },
    { kind: "wikilink", label: "Rules", target: "Rules" },
    { kind: "wikilink", label: "Other#Costs", target: "Other", heading: "Costs" },
    { kind: "external", label: "site", target: "https://example.org/#page" },
    { kind: "image", label: "chart", target: "img.png" },
    { kind: "external", label: "https://example.org/#ignore", target: "https://example.org/#ignore" },
  ]);
  expect(projection.tags).toEqual(["tax", "follow-up"]);
  expect(projection.tasks).toEqual([
    { taskIndex: 0, checked: true, text: "see rates #tax", sectionSlug: "plan-heading" },
    { taskIndex: 1, checked: false, text: "update Rules", sectionSlug: "plan-heading" },
    { taskIndex: 2, checked: false, text: "Other#Costs", sectionSlug: "next" },
  ]);
  expect(projection.codeBlocks).toEqual([
    { language: "ts", content: "#fence [[not a link]]\n" }, { language: "", content: "#indent\n" },
  ]);
  expect(projection.plainText).toContain("see rates #tax\nupdate Rules");
  expect(kit.extract("`#code` \\#no #yes [[one]] \\[[two]] [[three]]").tags).toEqual(["yes"]);
});

it("does not pass raw HTML, decoded entities or attribute-breaking values to the HTML parser", () => {
  const result = kit.renderHtml('<script>alert(1)</script>\n\n&lt;img&gt; <b title="x">bad</b>\n\n![a"b](p "a&quot;b")');
  expect(result).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(result).toContain("&lt;img&gt; &lt;b title=&quot;x&quot;&gt;bad&lt;/b&gt;");
  expect(result).toContain('alt="a&quot;b" title="a&quot;b"');
  expect(result).not.toMatch(/<(?:script|b)\b/);
  expect(kit.renderHtml('[[javascript:bad|" onclick="bad]]')).toContain('href="#javascript:bad">&quot; onclick=&quot;bad</a>');
  for (const target of ["JaVaScRiPt:alert(1)", "javascript&#58;alert(1)", "java&#x0d;script:bad", "data:text/html,evil",
    "VBscript:run", "file:///bad", "data:image/svg+xml,bad", "java&#x09;script&colon;bad"]) {
    const source = `[text](${target}) ![image](${target})`;
    expect(kit.renderHtml(source)).toBe("<p>text image</p>\n");
    expect(kit.parse(source).blocks[0].inlines.filter(t => t.target).map(t => t.safe)).toEqual([false, false]);
  }
});

it("targets the marker byte even after a definition, with empty tasks, nested lists, and explicit idempotent checked state", () => {
  const source = "- [x]: /url\n  [ ] verify `[X]` and [x]\n  - [X] β\n- [ ]\n";
  const before = load(source);
  const toggled = apply(before, { op: "toggleTask", taskIndex: 0 }, { op: "toggleTask", taskIndex: 2, checked: true });
  expect(toggled.state.markdown).toEqual("- [x]: /url\n  [x] verify `[X]` and [x]\n  - [X] β\n- [x]\n");
  expect(before.markdown).toBe(source);
  const again = apply(toggled.state, { op: "toggleTask", taskIndex: 1, checked: true });
  expect(again.state.markdown).toBe(toggled.state.markdown);
  expect(again.diff).toMatchObject({ changedInputs: [], recomputedDependents: [] });
});

it("reparses after every structural edit and replaces the entire section subtree without consuming its sibling", () => {
  const state = load("# A\n\nintro\n\n## Sub\n\n- [ ] x\n\n# B\n\nkeep\n");
  const appended = apply(state, { op: "appendToSection", slug: "a", markdown: "tail" }).state;
  expect(appended.markdown).toBe("# A\n\nintro\n\n## Sub\n\n- [ ] x\n\ntail\n\n# B\n\nkeep\n");
  const { state: next } = apply(appended, { op: "replaceSection", slug: "a", markdown: "# New\n\nbody" },
    { op: "insertBlock", blockIndex: 1, markdown: "extra" }, { op: "replaceBlock", blockIndex: 2, markdown: "revised" },
    { op: "deleteBlock", blockIndex: 1 });
  expect(next.sections.map(s => s.slug)).toEqual(["new", "b"]);
  expect(kit.extract({ state: next }).plainText).toBe("New\nrevised\nB\nkeep");
  expect(next.tasks).toEqual([]);
  const last = apply(next, { op: "insertBlock", blockIndex: kit.parse({ state: next }).blocks.length, markdown: "end" });
  expect(last.state.markdown.endsWith("keep\n\nend\n")).toBe(true);
});

it("normalizes unordered nested maps on raw frames and rejects duplicate keys, invalid snapshots and stale writes", () => {
  const state = load("---\na: 1\n---\n# Start\n");
  const original = canonical(state);
  const frame = { op: "apply", v: 1, state, ctx, baseTx: state.tx,
    edits: [{ op: "setFrontmatterKey", key: "settings", value: { z: true, a: { y: 1, b: ["x", -2] } } }] };
  const reply = raw(JSON.stringify(frame));
  expect(reply).toBe(canonical(JSON.parse(reply)));
  const edited = JSON.parse(reply).value.state;
  expect(kit.extract(kit.renderMarkdown({ state: edited })).frontmatter).toEqual(edited.frontmatter);
  expect(apply(edited, { op: "deleteFrontmatterKey", key: "settings" }).state.frontmatter).toEqual({ a: 1 });
  expect(JSON.parse(raw(JSON.stringify(frame).replace('"z":true', '"z":true,"\\u007a":true'))).code).toBe("InvalidRequest");
  expect(() => kit.validate({ state: { ...state, sections: [] } })).toThrowError(expect.objectContaining({ code: "InvalidSnapshot" }));
  expect(() => kit.apply({ state, ctx, baseTx: "0", edits: [] })).toThrowError(expect.objectContaining({
    code: "Conflict", details: { headTx: "1" },
  }));
  for (const [edit, code] of [[{ op: "deleteBlock", blockIndex: 100 }, "UnknownBlock"],
    [{ op: "toggleTask", taskIndex: 9 }, "UnknownTask"], [{ op: "replaceSection", slug: "x", markdown: "" }, "UnknownSection"]]) {
    expect(() => apply(state, { op: "setMarkdown", source: "# Changed" }, edit)).toThrowError(expect.objectContaining({ code }));
    expect(canonical(state)).toBe(original);
  }
});

it("keeps a fixed point over seeded metadata, delimiters, prose, whitespace and line endings", () => {
  const chunks = ["# a", "Label\n---", "# a", "A   \nB", "  * item", "```ts\n  #\n```", "~~~\n~~~", "> quote",
    "|x|y|\n|:-|-:|\n|a|b|", "- [X] Task", "`` ` ``", "**a _b_**", "[[Page#H|X]]", "&amp; α", "    s", "", "\0"];
  let seed = 9831;
  const pick = n => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n;
  for (let i = 0; i < 160; i++) {
    const blocks = Array.from({ length: 1 + pick(15) }, () => chunks[pick(chunks.length)]);
    const header = pick(2) ? `---\nz: [1, true, '3']\na: {id: ${i}, name: "Café"}\n---\n` : "";
    const source = (header + blocks.join("\n\n")).replaceAll("\n", pick(2) ? "\r\n" : "\n");
    const first = kit.renderMarkdown(kit.parse(source));
    expect(kit.renderMarkdown(kit.parse(first))).toEqual(first);
    expect(kit.renderMarkdown({ state: load(first) })).toEqual(first);
  }
});

it("bounds delimiter runs, nesting, source bytes, reference expansion and table padding without trapping", () => {
  for (const char of ["*", "[", "`", "~", "_"]) {
    expect(kit.parse(char.repeat(10000)).blocks.length).toBe(1);
  }
  const cases = [
    [">".repeat(10000), "blockDepth", 10000, 32],
    ["*".repeat(10000) + "x" + "*".repeat(10000), "inlineDepth", 33, 32],
    ["é".repeat(131073), "sourceBytes", 262146, 262144],
    ["|" + "x|".repeat(128) + "\n|" + "-|".repeat(128) + "\n" + "x|\n".repeat(128), "tableCells", 16512, 16384],
  ];
  for (const [source, reason, observed, limit] of cases) {
    expect(() => kit.parse(source)).toThrowError(expect.objectContaining({ code: "LimitExceeded", details: { reason, observed, limit } }));
  }
  const references = "[x] ".repeat(5000) + "\n\n[x]: /" + "q".repeat(300);
  expect(() => kit.renderHtml(references)).toThrowError(expect.objectContaining({
    code: "LimitExceeded", details: expect.objectContaining({ reason: "expandedBytes" }),
  }));
  expect(MarkdownError.prototype).toBeInstanceOf(HostError);
  expect(() => kit.parse("---\na: 1\na: 2\n---\n")).toThrow(MarkdownError);
  expect(kit.renderHtml("ok")).toBe("<p>ok</p>\n");
});
