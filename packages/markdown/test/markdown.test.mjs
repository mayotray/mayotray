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

it("round-trips BOM, nulls, exact decimal lexemes and nested metadata through ABI v1", () => {
  const prefix = "\uFEFF--- \r\ntags:\r\ndraft: null\r\nweight: 1.50000000000000000000001\r\nscientific: 2e500\r\n" +
    "authors:\r\n  - 名: Ada\r\n    profile: {roles: [writer, null], rank: 9007199254740993}\r\n" +
    "título: Review\r\n--- \t\r\n";
  const source = prefix + "# Body\r\n";
  const expected = {
    "": [["título", "Review"]],
    authors: [{ "": [["名", "Ada"]], profile: { roles: ["writer", null], rank: "9007199254740993" } }],
    draft: null, scientific: "2e500", tags: null, weight: "1.50000000000000000000001",
  };
  const tree = kit.parse(source);
  expect(tree.frontmatter).toEqual(expected);
  expect(tree.blocks[0].startByte).toBe(Buffer.byteLength(prefix));
  expect(tree.blocks[0].startLine).toBe(11);
  expect(kit.renderHtml(source)).toBe('<h1 id="body">Body</h1>\n');
  expect(kit.renderMarkdown("\uFEFF# Body")).toBe("# Body\n");
  const state = load(source);
  expect(state.frontmatter).toEqual(expected);
  expect(state.markdown).toBe("# Body\n");
  const formatted = kit.renderMarkdown({ state });
  expect(formatted).not.toContain("\uFEFF");
  expect(formatted).toContain("名: Ada");
  expect(kit.renderMarkdown(formatted)).toBe(formatted);
  expect(kit.extract(formatted).frontmatter).toEqual(expected);
  expect(kit.fromRows(kit.toRows(state))).toEqual(state);
  const edited = apply(state, { op: "setFrontmatterKey", key: "título", value: { person: "Lin" } }).state;
  expect(kit.extract(kit.renderMarkdown({ state: edited })).frontmatter[""]).toEqual([["título", { person: "Lin" }]]);
  expect(kit.validate({ state: edited })).toEqual({ tx: "2" });
  for (const value of [null, [[1]], [{ nested: 1 }], { "": [["名", "Lin"]] }]) {
    expect(() => apply(state, { op: "setFrontmatterKey", key: "título", value })).toThrowError(
      expect.objectContaining({ code: "InvalidRequest" }),
    );
  }
  expect(JSON.parse(raw('{"op":"parse","source":null,"v":1}')).code).toBe("InvalidRequest");
  expect(JSON.parse(raw(JSON.stringify({ op: "apply", v: 1, state, ctx, baseTx: state.tx,
    edits: [{ op: "toggleTask", taskIndex: 0, checked: null }] }))).code).toBe("InvalidRequest");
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

it("keeps tags on real text boundaries and distinguishes internal Markdown links", () => {
  const source = "**bold**#no `code`#no [rel](./other.md)#no <https://example.org/>#no <b>x</b>#no\n" +
    "x &#35;entity &num;also \\#escape #123 #1a #project/sub/deep #ok\n\n" +
    "[a\\]b] #later &#91;&#91;entity&#93;&#93; [[a*b*c]] ![[embed]] [frag](#top) [site](//example.org) " +
    "[bad](javascript:alert(1))\n\n[a\\]b]: /u";
  const expected = [["internal", "./other.md"], ["external", "https://example.org/"], ["internal", "/u"],
    ["wikilink", "a*b*c"], ["wikilink", "embed"], ["internal", "#top"], ["external", "//example.org"],
    ["external", "javascript:alert(1)"]];
  const projection = kit.extract(source);
  expect(projection.tags).toEqual(["project/sub/deep", "ok", "later"]);
  expect(projection.links.map(({ kind, target }) => [kind, target])).toEqual(expected);
  expect(kit.extract("`[[a*b*c]]` [safe](/[[a*b*c]])").links.map(l => l.target)).toEqual(["/[[a*b*c]]"]);
  expect(kit.extract("[a\\]b] #retained \\#hidden\n\n[a\\]b]: /u").tags).toEqual(["retained"]);
  const state = load("[relative](./a.md)");
  const legacy = { ...state, links: [{ ...state.links[0], kind: "external" }] };
  expect(kit.validate({ state: legacy })).toEqual({ tx: legacy.tx });
  expect(apply(legacy, { op: "setFrontmatterKey", key: "draft", value: false }).state.links).toEqual(state.links);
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

it.each([
  ["one\n# H\ntwo\n", "one\n\ntwo\n"],
  ["one\n```\nx\n```\ntwo\n", "one\n\ntwo\n"],
  ["one\n# H\n---\n", "one\n\n---\n"],
  ["one\n\n# H\ntwo\n", "one\n\ntwo\n"],
  ["one\n# H\n\ntwo\n", "one\n\ntwo\n"],
  ["one\n\n# H\n\ntwo\n", "one\n\n\ntwo\n"],
])("keeps both neighbors intact when removing the middle block in %s", (source, expected) => {
  const before = load(source);
  const shape = state => kit.ast({ state }).blocks.map(({ kind, text }) => [kind, text]);
  const remaining = shape(before).toSpliced(1, 1);
  for (const edit of [{ op: "deleteBlock", blockIndex: 1 }, { op: "replaceBlock", blockIndex: 1, markdown: "" }]) {
    const { state } = apply(before, edit);
    expect(state.markdown).toBe(expected);
    expect(shape(state)).toEqual(remaining);
  }
});

it("does not add separators for empty insertions or at a deleted edge", () => {
  const before = load("one\n# H\ntwo\n");
  const empty = apply(before, { op: "insertBlock", blockIndex: 1, markdown: "" });
  expect(empty.state.markdown).toBe(before.markdown);
  expect(empty.diff.changedInputs).toEqual([]);
  expect(apply(before, { op: "deleteBlock", blockIndex: 0 }).state.markdown).toBe("# H\ntwo\n");
  expect(apply(before, { op: "deleteBlock", blockIndex: 2 }).state.markdown).toBe("one\n# H\n");
});

it.each([
  ["```js\ncode\n", "```\n"],
  ["  ~~~~~\n~~~\n", "~~~~~\n"],
  ["<!-- note\n", "-->\n"],
  ["```js\ncode\n```` \t\n", ""],
  ["- item\n  ```\n  code\n", ""],
])("closes only unfinished top-level blocks before inserting at EOF: %s", (source, closer) => {
  const before = load(source);
  const blockIndex = kit.ast({ state: before }).blocks.length;
  const insert = markdown => apply(before, { op: "insertBlock", blockIndex, markdown });
  expect(insert("").state.markdown).toBe(source);
  const { state } = insert("outside");
  expect(state.markdown).toBe(`${source}${closer}\noutside\n`);
  expect(kit.ast({ state }).blocks.at(-1)).toMatchObject({ kind: "paragraph", text: "outside" });
});

it.each(["```js\nhello\n# Not a heading\n", "  ~~~~~\n~~~\n", "<!--\ncomment\n", "```\n"])(
  "appends prose outside an unfinished block: %s", unfinished => {
    const before = load("# Log\n\n" + unfinished);
    const { state } = apply(before, { op: "appendToSection", slug: "log", markdown: "Ready. #next" });
    expect(kit.renderHtml({ state })).toMatch(/<p>Ready\. #next<\/p>\n$/);
    expect(kit.extract({ state }).tags).toEqual(["next"]);
    expect(state.sections.map(s => s.slug)).toEqual(["log"]);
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
    ["é".repeat(262145), "sourceBytes", 524290, 524288],
    ["|" + "x|".repeat(128) + "\n|" + "-|".repeat(128) + "\n" + "x|\n".repeat(256), "tableCells", 32896, 32768],
  ];
  for (const [source, reason, observed, limit] of cases) {
    expect(() => kit.parse(source)).toThrowError(expect.objectContaining({ code: "LimitExceeded", details: { reason, observed, limit } }));
  }
  const references = "[x] ".repeat(8000) + "\n\n[x]: /" + "q".repeat(300);
  expect(() => kit.renderHtml(references)).toThrowError(expect.objectContaining({
    code: "LimitExceeded", details: expect.objectContaining({ reason: "expandedBytes" }),
  }));
  expect(MarkdownError.prototype).toBeInstanceOf(HostError);
  expect(() => kit.parse("---\na: 1\na: 2\n---\n")).toThrow(MarkdownError);
  expect(kit.renderHtml("ok")).toBe("<p>ok</p>\n");
});

it("parses, extracts, renders, validates and structurally edits a 500 KiB technical document", () => {
  const bytes = 500 * 1024;
  const chapter = "## Deploy\n\nPrepare the [release](./runbook.md#release), then run `make check`. #ops/release\n\n" +
    "- [ ] Validate the result\n- [x] Capture logs\n\n" +
    "| Phase | Owner |\n| --- | --- |\n| Verify | Café |\n\n~~~sh\nmake check\n~~~\n\n";
  const start = "# Runbook\n\n";
  const count = Math.floor((bytes - Buffer.byteLength(start)) / Buffer.byteLength(chapter));
  const body = start + chapter.repeat(count);
  const remaining = bytes - Buffer.byteLength(body);
  const source = body + " ".repeat(remaining - 1) + "\n";
  expect(Buffer.byteLength(source)).toBe(bytes);
  expect(kit.parse(source).blocks.some(block => block.kind === "table")).toBe(true);
  expect(kit.extract(source)).toMatchObject({ tags: ["ops/release"] });
  expect(kit.renderHtml(source)).toContain('<a href="./runbook.md#release">release</a>');
  const state = load(source);
  const { state: edited } = apply(state, { op: "appendToSection", slug: "runbook", markdown: "Ready." });
  expect(kit.validate({ state: edited })).toEqual({ tx: "2" });
  expect(kit.renderHtml({ state: edited })).toMatch(/<p>Ready\.<\/p>\n$/);
  expect(kit.parse("é".repeat(262144)).source.length).toBe(262144);
}, 15000);
