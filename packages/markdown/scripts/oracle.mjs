import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createMarkdown } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const kit = createMarkdown({ wasm: loadMarkdownWasm() });
function pinned(file, digest) {
  const data = readFileSync(file);
  assert.equal(createHash("sha256").update(data).digest("hex"), digest, `Unexpected revision: ${file}`);
  return data.toString();
}
const common = JSON.parse(pinned(process.argv[2], "d431b29d97b6f73e69d547109cf5081578fac931e72afe95639ebe766c1b2a20"));
const extensions = pinned(process.argv[3], "a2a45e98be9fca95f564f927265a0f63beea6cae5369d1cf4bde44caa51b2a3a");

function safeExpected(html, blocks) {
  const raw = blocks.flatMap(block => block.kind === "html" ? [block] :
    [...(block.inlines ?? []), ...(block.rows ?? []).flat().flatMap(cell => cell.inlines)].filter(t => t.kind === "html"));
  for (const { text } of raw) {
    html = html.replace(text, () => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;"));
  }
  return html;
}

function check(markdown, html, name, example) {
  const ast = kit.parse(markdown);
  const canonical = kit.renderMarkdown(ast);
  assert.equal(kit.renderMarkdown(kit.parse(canonical)), canonical, `${name} ${example}: formatter`);
  const actual = kit.renderHtml(ast).replace(/(<h[1-6]) id="[^"]*"/g, "$1").replaceAll("&#39;", "'")
    .replace(/<input (checked="" )?disabled="" type="checkbox">/g, '<input type="checkbox" $1disabled="" />');
  let expected = safeExpected(html, ast.blocks);
  if (name === "CommonMark") {
    if ([548, 590].includes(example)) {
      expected = expected.replaceAll("[[foo]]", '<a class="wikilink" href="#foo">foo</a>');
    } else if ([596, 598, 599, 601].includes(example)) {
      expected = expected.replace(/<a href="[^"]*">([^<]*)<\/a>/, "$1");
    } else if ([602, 606, 608, 611, 612].includes(example)) {
      expected = expected.replace(/https:\/\/[\w./]+|[\w+]+@[\w.]+/, label =>
        `<a href="${label.includes("@") ? "mailto:" : ""}${label}">${label}</a>`);
    }
  } else {
    expected = expected.replace(/<a href="xmpp:[^"]*">([^<]*)<\/a>/g, "$1");
    if (html === "<IGNORE>\n") expected = "<p>This shouldn't crash everything: (<em>A</em>@_.A</p>\n";
  }
  assert.equal(actual, expected, `${name} ${example}: ${markdown}`);
}

assert.equal(common.length, 652);
for (const { markdown, html, example } of common) check(markdown, html, "CommonMark", example);
let count = 0;
for (const chapter of extensions.split(/^## /m).slice(1)) {
  if (!["Tables", "Strikethroughs", "Autolinks", "Task lists"].includes(chapter.split("\n")[0])) continue;
  for (const [, source, html] of chapter.matchAll(/^`{32} example\n([^]*?)^\.\n([^]*?)^`{32}$/gm)) {
    check(source.replaceAll("→", "\t"), html, "GFM", ++count);
  }
}
assert.equal(count, 24);
console.log(`${common.length} CommonMark 0.31.2 and ${count} GFM examples matched the safe dialect and idempotence checks.`);
