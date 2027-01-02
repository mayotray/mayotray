# Host provenance and replay

`Revision.digest` is still the SHA-256 of the canonical snapshot. `Entry.commit`
adds a second digest over a `mayotray.commit/1` header. It binds the document,
engine, transaction, parent commit, state, exact build, build label, tier,
operation, context, patch, diff and transaction metadata. Neither the revision
wire format nor the retry receipt changes.

## Recording time

New durable commits include `header.recordedAtMs`, including genesis, forks
and reverts. The host samples its clock during staging after evaluation.
This records a host observation, with no guarantee of global order or exact
storage publication time. A duplicate request reuses the winning commit.
Replay uses the original header and execution context.

The default clock uses `Date.now()`. A host can supply
`sampleRecordedAtMs(): string | Promise<string>` for another clock.
Samples must be canonical unsigned 64-bit Unix millisecond strings.
The host holds the previous recording time when its clock moves backward.
In that case, `header.observedAtMs` retains the lower sample. Each document
has its own ordering. Changing `ctx.clockMs` never sets recording time.

- `host.recording(tx?)` returns the revision, recording time and original sample.
  Both times are null for undated history.
- `host.readAtTime(ms)` searches a fixed head through the retained journal.
  It returns `{ revision, state, recordedAtMs }` for the last qualifying
  transaction. The cutoff is inclusive. A known later genesis returns null.
  Undated or pruned history can raise `TimeUnavailable` or `BelowFloor`.
  If compaction races the lookup, only the floor can advance. If the floor
  overtakes the sampled head, the lookup reports `BelowFloor`.
- `host.read({ at: tx })` still selects an exact transaction within a tie.

The built-in SQLite adapter has a recording-time index, while the Memory and
KV adapters search entries by transaction without loading snapshots. The host
checks the neighboring commit evidence and verifies the selected snapshot.
It does not search archived slices. Commit digests change when recording
evidence differs, even when application state is identical. The standalone
Brain and embedded Sheet guests must support dated revision evidence before
they can verify new journals.

## Capture evidence at execution

```ts
import { compileBuild, createDurableHost } from "@mayotray/host";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";

const module = compileBuild(wasmBytes);
const kit = createSheetKit(module);
const { engine, tier } = kit.info();
const host = createDurableHost({
  doc, actor, storage, authorize, sampleContext, archive,
  kit, brain: createBrainPort(module), engine, tier,
  build: "close-2026", requireBuild: true,
});
await host.apply({
  baseTx, requestId, edits,
  txMeta: { cause: "event", inputTags: { price: "observed" }, evidenceRefs: [quoteId] },
});
const end = await host.pin();
```

`compileBuild` takes a private byte copy before compiling and hashing it.
Pass its module (not the original bytes) to the SDK. The host observes which
module the synchronous kit mutation actually invoked. `buildDigest(module)`
returns its registered digest for read-only work. The SDK and application must
use the same host instance. Kit code, row codecs and authorization callbacks
are trusted host code; the digest identifies the Wasm, not the surrounding JS.

For compatibility, an unregistered precompiled module or a JS-only kit can still
write chained headers with `buildDigest: null`. The WebAssembly API cannot
recover the original bytes. A build label is never substituted. `requireBuild`
rejects those writes, as does extending an already measured head with an
unregistered kit. Commits without a build digest cannot be pinned, sliced or sealed. Old
headerless history remains readable; the first new header after it links to
a domain-separated digest of that legacy revision, not invented evidence.

The actor comes from the host. Unclassified edits default to `decision`;
reverts always carry `revert`. Only mark external inputs `event`. A revert
retains its canonical target snapshot, bound by the target digest in its
operation, so the window need not fetch an older transaction.

### Trust boundary for precompiled modules

Prefer `compileBuild(bytes)` wherever the runtime can compile bytes. When a
platform supplies an opaque `WebAssembly.Module`, such as a static Workers
Wasm import, use `await registerPrebuiltModule(module, { digest, readBytes })`
from `@mayotray/host` before creating the kit. `digest` is the 64 lowercase
hex characters of the release manifest's SHA-256 (without a `sha256:` prefix).
Registration checks the zero-import, six-export ABI, including private Wasm32
memory and export arities. A module cannot be reassigned to a different digest,
including one already measured by `compileBuild`.

Registration is a **deployment assertion**, not measurement, signature
verification, or proof that the opaque module matches the manifest. The
application must verify the manifest and ensure the static import is the exact
artifact it describes before deploying. Never register a module or digest
chosen by an untrusted caller. The commit wire format is unchanged and does not
distinguish a registered assertion from a measured build.

`requireBuild: true`, `pin`, `slice` and replay accept that assertion. For
`seal` and subsequent `compact`, provide `readBytes` (or use a byte-measured
resolver where compilation is allowed). `readBytes` can retrieve the actual
release binary from a deployment asset or immutable artifact store. Sealing
copies and hashes these bytes against the registered digest **before** writing
the archive. Missing bytes fail with `BuildUnavailable`; a digest mismatch
fails with `BuildMismatch`. Verifying those bytes does not independently
authenticate the opaque runtime module.

## Verify and replay

Keep trusted pins **outside** the storage being checked. A hash chain proves
integrity relative to a pin, not the identity of the person who supplied it.
Pass both bounds to constrain the opening point too.

```ts
import { BacktestRunner, reexecuteSlice, restoreSlice } from "@mayotray/host";

const window = await host.slice(start.tx, end.tx, end);
const bounds = { start, end };
const restored = await restoreSlice(window, bounds, kit);
const executed = await reexecuteSlice(window, bounds, resolveKit);
const runner = await BacktestRunner.open(window, bounds, resolveKit);
const opening = runner.opening();
const alternative = await runner.run(state => decide(state));
```

`slice` is a read: one verified opening state plus at most 1,000 following
transactions, with no live writes. Without an external pin it checks internal
consistency only. `restore` verifies patches and state hashes. `re-execute`
also checks build identities and reruns operations at the original transactions,
comparing every state and diff. `resolveKit(digest)` must return a trusted kit
using the matching measured or registered module. For a single build, use `() => kit`.
Keep the row codec compatible within a document incarnation.

In an SDK's durable wrapper, call `host.reexecute(window, bounds)` to use the
same journal kit as the live host, or supply `resolveKit` in the host options
to replay across measured builds. Replay consumes a detached slice and
trusted pins; it does not read or change live storage.

`re-decide` starts from the opening state, applies only external events in order,
and passes the policy one detached state after each event. The policy returns
replacement edits, or `[]` for none. The simulated transaction advances for each
event and nonempty decision. The kit recomputes its own derived values; historical
decisions, derived commits and reverts are not fed back. Choose a start before
the decisions being tested. This is data separation, not a sandbox: don't give
the policy a closure over the window, live storage or scoring outcomes.

## Explicit retention

Provide a durable `SliceArchive` with `put` and `get` and authorize `seal` and
`compact` separately. `seal(through)` defaults to the head, re-executes from
the current floor, stores the window plus build bytes indexed by digest,
and verifies readback before returning `{ key, start, end }`. Configure
`resolveKit` when the prefix spans builds. Persist the returned pins separately.
For long histories seal and compact in windows of at most 1,000 transactions.

`compact(through)` requires that exact sealed prefix, rechecks the archive and
bytes, then atomically installs the floor checkpoint and removes older journal
and checkpoint rows. Retry receipts survive by default. The optional third
argument `{ pruneReceiptsBeforeTx }` expires old results strictly below the
cutoff, never at or above the new floor. Keep outstanding retries inside the
window: sealed slices do not contain receipts. Spent IDs cannot be reused for
new writes. Older reads fail with `BelowFloor`.
The adapter and archive are privileged; do not expose their write methods to
consumers. Preserve sealed objects independently of hot storage. Cold replay
needs only the bundle, trusted bounds and the matching SDK codecs:

```ts
const bundle = await archive.get(key);
if (!bundle) throw new Error("Missing sealed slice");
const result = await reexecuteSlice(bundle.slice, { start, end }, digest =>
  createSheetKit(compileBuild(bundle.builds[digest]!)));
```

## Independent records

- `CutCatalog.bind(scope, name, cut)` performs one atomic create-or-get. A
  local tag has one member. `captured` makes no settlement claim. `settled`
  requires a trusted Link module and `loadProof(scope, digest)` providing
  `cutProofDigest({ members, state })` evidence for exactly those pins. The
  catalog runs `link.checkCut`. On bind and resolve, the graph and ordered
  cursors must reproduce the state digest of every Link registry member at
  its pinned transaction. With no registry member the caller selects the graph.
- `UseLog.publish({ report, inputPins }, render)` returns output only after
  recording its digest, builds, checks and pins. Render from the supplied pins,
  not current heads, and supply every directly used build digest. Output is
  canonical JSON or raw `Uint8Array` bytes. Use `advise`, `affected()` and
  `publish({ supersedes: id }, render)` to reissue without rewriting history.
  `entries()` supplies the bounded evidence for Facts or Graph projections.
- `OutcomeDag.record` stores content-addressed summaries and deltas separately.
  `promote` selects a child, `lineage` verifies the winning path, and
  `pruneRejected(roots)` drops only losing deltas. Pass **all** retained roots
  and serialize pruning with writes.

The three catalogs default to memory for detached use. Supply durable
`CutStorage`, `UseStore` and `OutcomeStore` implementations for shared use.
None of these records restamp a document or change its commit digest.
