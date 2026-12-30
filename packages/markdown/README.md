# @mayotray/markdown

An experimental, deterministic Markdown primitive. One pure Blood parser supplies the
indexed document, safe HTML fragment, canonical Markdown, search text, links, tasks
and section edits. It does not fetch links or images. No DOM, clock, storage, regex
engine or network service is required.

## Install

```sh
pnpm add @mayotray/markdown
# or
npm install @mayotray/markdown
```

## Read and edit a page

```ts
import { createMarkdown, toRows, fromRows } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const kit = createMarkdown({ wasm: loadMarkdownWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const source = "---\ntitle: Runbook\n---\n# Release\n\n- [ ] Read [[Guide#Tests|the checklist]] #qa\n";
const page = kit.parse(source);
const { toc, links, tags, tasks } = kit.extract(page);
// toc[0].slug = "release"; tags = ["qa"]; links[0].heading = "Tests"

const draft = kit.apply({
  ...kit.init({ ctx }), baseTx: "0", ctx, edits: [{ op: "setMarkdown", source }],
});
const { state, diff } = kit.apply({
  state: draft.state, baseTx: draft.state.tx, ctx, edits: [
    { op: "toggleTask", taskIndex: tasks[0]!.taskIndex, checked: true },
    { op: "appendToSection", slug: toc[0]!.slug, markdown: "Ready." },
    { op: "setFrontmatterKey", key: "review", value: { passed: true, steps: [1, 2] } },
  ],
});
const restored = fromRows(toRows(state));
kit.validate({ state: restored });
const html = kit.renderHtml({ state: restored });
const markdown = kit.renderMarkdown({ state: restored });
```

The browser/Worker root accepts bytes or a compiled module. Load the package's
`@mayotray/markdown/wasm/markdown.wasm` asset with your bundler or fetch your own
trusted copy. Only `./node` reads the filesystem. `./tools.json` is a plain JSON
Schema catalog, not a server.

## Document model

`parse` (alias `ast`), `extract`, `renderMarkdown` and `renderHtml` take a string,
`{ source }`, `{ state }`, or a previously returned AST. An AST retains `source`
so the SDK can send it back through the parser. Its derived fields are not trusted
instructions. Each ABI projection accepts exactly one of `source` and `state`.

- `blocks` is a flat preorder tree. `blockIndex` and `parent` are zero-based indices
  at this revision. `startByte` (inclusive) and `endByte` (exclusive) address UTF-8
  bytes of `source`, not JavaScript string positions. `startLine` and `endLine` are
  one-based and inclusive. Heading `depth` is 1–6. Slugs keep lowercased Unicode
  letters/digits, `_` and `-`, convert spaces to `-`, use `section` when empty, and
  disambiguate collisions in source order (`intro`, `intro-1`, …).
- Inlines are ordered events: `text`, `code`, `html`, `softBreak`, `hardBreak`,
  `tag`, `wikilink`, `autolink`, and balanced `emphasis`, `strong`, `strikethrough`,
  `link` and `image` events with `end…` closers. Link/image openers include the
  plain label, target, optional title and `safe` decision. Lists include ordered
  starts, tightness, item children and optional checkbox state. The first row of
  each pipe table is its header; cells contain their own text and inline events.
- `extract` returns `{ frontmatter, toc, links, tags, tasks, codeBlocks, plainText }`
  in one call. `[[page#section|alias]]` keeps target and heading separate. Tags
  are unique in first-seen order, case-sensitive, without `#`. They must start at
  a prose boundary and start with a letter or underscore; `#ops/deploy` is one tag.
  Escapes and entities do not introduce tag or wikilink markers. Code, headings,
  URL fragments and link labels are not scanned for tags. Relative and fragment
  Markdown links have `kind: "internal"`; scheme and network-path links are
  `external`, images and wikilinks have their own kinds. Plain text includes code.
  Task indices follow document order, with the preceding heading slug when present.
- A leading `---` pair delimits a YAML mapping. One leading UTF-8 BOM is ignored;
  trailing spaces or tabs on either delimiter are allowed. Values are strings,
  booleans, null (including an empty value), exact safe integers, bounded
  recursive lists and maps. Finite decimal/exponent lexemes and base-ten integers
  outside the safe integer range are preserved as exact strings (e.g. `1.10`
  becomes `"1.10"`); rendering emits them as strings, without rounding. Duplicate
  keys, nonfinite scalars, explicit YAML tags and aliases are refused.
- Keys may be nonblank UTF-8 text. ASCII keys are exposed directly. To preserve
  ABI v1's ASCII JSON field names, non-ASCII keys appear under the reserved empty
  property as sorted `[key, value]` pairs at each map level. For example,
  `title: Draft` and `título: Borrador` produce
  `{"":[["título","Borrador"]],"title":"Draft"}`. Use the real UTF-8 key for a
  top-level metadata edit, or pass YAML to `setMarkdown` for richer values.
- Formatting is deliberately conservative: recursively sort metadata, consistently
  emit YAML, normalize body line endings to LF, replace NUL and terminate a nonempty
  body with a newline. Preserve authored punctuation, whitespace, references, fence
  lengths and hard breaks. A leading blank line disambiguates a body that could
  otherwise be read as metadata. Reformatting the result is byte-idempotent.

## Transactions, Brain and Link

`apply` compares `baseTx`, resolves edits in order against the staged page and
commits once. An error leaves the caller's state unchanged. Use `MarkdownError`
(`HostError`) for domain refusals, including `Conflict` with `details.headTx`.

| Edit | Semantics |
| --- | --- |
| `setMarkdown { source }` | Replace body and metadata. |
| `setFrontmatterKey { key, value }`, `deleteFrontmatterKey { key }` | Update one top-level key. Set values accept strings, booleans, safe integers, flat scalar lists and nested ASCII-keyed maps. Missing-key deletion is a no-op. |
| `toggleTask { taskIndex, checked? }` | Change one checkbox byte, including nested tasks, or preserve it when already in the requested state. |
| `replaceSection { slug, markdown }` | Replace a top-level heading **and** its content and deeper subheadings, stopping before the next peer or ancestor. Include the new heading in the replacement. |
| `appendToSection { slug, markdown }` | Insert after that entire subtree; close an unfinished trailing code fence or HTML comment first. |
| `insertBlock`, `replaceBlock`, `deleteBlock` | Address a top-level `blockIndex`; insert before the index (`blocks.length` appends). Insert/replace take `markdown`. Replace a container as a unit, not a nested child. |

Snapshots store the canonical body in `markdown`, separate `frontmatter` and verified
section, task and link indexes. `toRows`/`fromRows` expose `meta`, `document`, keyed
`frontmatter`, and ordinal `section`, `task`, `link` rows. `validate` reparses the
body rather than accepting forged indexes. Diff selectors use namespace
`mayotray.markdown`: `document` and `frontmatter` are inputs; `sections`, `tasks`
and `links` are affected projections. A no-op still advances the transaction but
emits no selectors. `fork` resets tx to zero; `transition` restores validated
content at a new forward transaction.

```ts
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableMarkdown } from "@mayotray/markdown";

const book = createDurableMarkdown({
  wasm: compileBuild(loadMarkdownWasm()),
  store: {
    doc: "release", actor: "reviewer", storage: new MemoryStorage(),
    brain: createBrain({ wasm: loadBrainWasm() }), requireBuild: true,
    sampleContext: () => ctx, authorize: () => true,
  },
});
await book.create({ requestId: "new" });
await book.apply({ requestId: "first", baseTx: "0", edits: [{ op: "setMarkdown", source }] });
const index = await book.extract({ at: "1" });
const slice = await book.slice("0");
```

The wrapper forwards strict host options including archive and resolver stores,
pins, detached `reexecute(slice, range)` and history reads. The offline CLI offers
`inspect`, `audit`, `trace --target SLUG`, `impact --target SLUG` and `preview`
on snapshots or verified slices. For example:

```sh
mayotray preview page.json --kind markdown --set '{"op":"toggleTask","taskIndex":0}' --json
```

## Limits and verification

Source: 524,288 UTF-8 bytes. Up to 32 block containers or 32 inline levels, 24,000
blocks, 96,000 inline events, 32,768 padded table cells, 1,024 bytes per slug and
2 MiB each for expanded link data and repeated section references. Metadata: 64 KiB,
8 map/list levels, 128 keys/map, 128 bytes/key, 256 items/list and 4,096 nodes. A batch
has up to 64 edits and 4 MiB of structural reparse input (at most eight full-size
page scans); snapshots are at most 4 MiB. ABI v1 retains its 8 MiB frame cap,
which can further bound dense AST replies. Budget refusals include `reason`, `observed`
and `limit`. Invalid wire shapes and noncanonical numbers are invalid requests.

From this checkout, measure warm raw Wasm over 500 KiB of technical documentation,
including the three-call sequence, edits, linear memory, and byte checks between samples. The
script also accepts your own Markdown files; with no files it repeats this guide.
The optional oracle takes two hash-pinned files, not a runtime network dependency:

```sh
node packages/markdown/scripts/benchmark.mjs packages/{host,doc,search,calendar,table,inventory}/README.md
curl -fsSL https://spec.commonmark.org/0.31.2/spec.json -o /tmp/commonmark.json
curl -fsSL https://raw.githubusercontent.com/github/cmark-gfm/7fe8904ee31fa24b772ae565c4908b1394850de6/test/extensions.txt -o /tmp/extensions.txt
node packages/markdown/scripts/oracle.mjs /tmp/commonmark.json /tmp/extensions.txt
```

The oracle checks all 652 CommonMark examples and 24 GFM table, task, strike and
autolink cases with explicit expectations for the safe dialect, heading IDs,
wikilinks, extended autolinks and serialization. This is not a claim of byte parity
with unsafe HTML or support for unrelated extensions such as footnotes.

## Blood

Blood is pinned to `0.0.26`. The versioned install form is shown for release
tooling; until this primitive ships in a tag, build from the workspace instead.

```sh
blood pkg add --path blood/mayotray_markdown --name mayotray.markdown github:mayotray/mayotray@v0.2.0
```

## Trust Boundary

The Wasm core performs no I/O. It escapes raw HTML, quotes attributes, restricts
links and images to relative destinations, fragments, HTTP(S) and mail addresses,
and emits disabled checkboxes. Wikilinks render as local fragments. Only use
`renderHtml` as an HTML fragment, never as script, CSS or attribute source. Extracted
URLs and the AST are untrusted data and retain even rejected destinations. The
host controls external navigation, remote image loading, origin policy, access,
trusted build and commit pins, storage durability and publication. The permissive
authorization and in-memory store above are examples, not production policy.
