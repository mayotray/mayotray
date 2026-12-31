# @mayotray/selection

Save a name, a rule, and the references it selects at a specific source revision.
An image editor can reopen a handle mask and pass it to a paint operation.
A spreadsheet can save matching cell addresses with the same API.
Brain plans the selection revisions and verifies revision links. The application interprets its own references.

```sh
npm install @mayotray/selection @mayotray/brain @mayotray/host
```

## One application

This example uses an application function to resolve saved mask references.
The image editor supplies the source head and the authorization check.

```ts
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createSelections } from "@mayotray/selection";

const selections = createSelections<{ mask: string }>({
  actor,
  brain: createBrain({ wasm: loadBrainWasm() }),
  authorize,
  head: doc => image.head(doc),
  async resolve(rule, input) {
    if (rule.block.runtime !== "mask/1") return null;
    const masks = await image.masksAt(rule.doc, input.tx);
    return rule.inputs.map(ref => masks.has(ref.mask) && ref.mask === rule.block.source);
  },
});

const key = { doc: "mug", name: "Handle" };
const saved = await selections.define({
  ...key,
  inputs: [{ mask: "handle.png" }, { mask: "rim.png" }],
  block: { runtime: "mask/1", source: "handle.png" },
}, null);
const original = await selections.read(key, saved.revision.tx);
```

This rule selects existing mask references. The image editor retains those files.
Use stable references encoded as canonical JSON. Each rule accepts 1 to 1,024 unique inputs.
The serialized rule limit is 131,072 UTF-16 code units.

- Use the current selection transaction as the second argument to `define` for an edit.
- Use `read(key)` for the latest version.
- Pass `result.refs` to a second rule to refine a snapshot.
- Call `reconcile(false)` to find stale names.
- Call `reconcile(true)` after source edits to refresh changed inputs.
- Call `refresh(key)` to retry a failed evaluation.

A rule edit changes `definitionTx`. A source edit advances the input revision and preserves `definitionTx`.
Check `failure` before using the result. A failed evaluation retains the last successful result with its original input.
An empty match returns an empty list. A child receives a snapshot of its parent's references. The application owns parent refresh order.

## Save a computed mask and rerun its code

The [mug test](test/mug.test.mjs) uses the original 800 × 768 photo and the [handle finder](test/mug/finder.mjs).
The finder locates the largest enclosed opening in a dark blue mug on white. It follows the loop on that side.
The application passes the image as one candidate and stores the JavaScript module text in `rule.block.source`.
The [test host](test/mug/run.mjs) checks the code against a reviewed digest before loading it.
It returns the entire grayscale PNG with the membership flags.

```ts
return {
  membership: [true],
  artifact: { mediaType: "image/png", base64: png.toString("base64") },
};
```

Selection saves the bytes in `result.artifact` alongside the source revision.
Each inline artifact accepts up to 4 MiB of canonical base64 text (3 MiB decoded).
A change to the artifact triggers `membershipChanged` even when the selected reference stays the same.
Use external references for larger data.

A second process opens the database with a fresh Brain and a mirrored, repositioned photograph.
It calls `refresh` with the saved name. The host runs the stored source on the changed pixels.
A third instance reads both masks from SQLite. The test compares every pixel against the original reference and its transformed counterpart.
The test keeps the reference mask outside the resolver.

Run the example from the repository root with the pinned Blood toolchain installed.

```sh
pnpm --filter @mayotray/selection... build
pnpm exec vitest run packages/selection/test/mug.test.mjs
```

## Storage

The default log lives in memory. For Node, pass a SQLite log when creating the catalog.

```ts
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createSqliteSelectionLog } from "@mayotray/selection/sqlite";

using store = createSqliteStore({ path: "editor.db" });
const log = createSqliteSelectionLog<{ mask: string }>(store);
```

Reuse the same file and actor to read earlier versions after restart.
Custom logs must compare the head and append the entry atomically.
Each name belongs to one actor and document. The host controls retention of source revisions and masks.

## Trust Boundary

Selection checks authorization, compares revisions, and validates membership flags.
The host authenticates the actor and supplies the Brain instance, trusted storage, and resolver.
Resolve only approved runtimes. Treat stored source as data. Read the specified source revision during evaluation.
Use a shared exclusive writer for source edits and selection writes when they must serialize.
The host decides when to refresh. Tray supplies this coordination for its supported engines.
