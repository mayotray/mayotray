# @mayotray/cli

Ask what broke, why it broke, and what an edit would change. `mayotray` runs locally on Node 24 or Bun 1.4. It reads a file or `-` (stdin), loads only packaged Wasm, and never saves a workbook, writes a journal, contacts a service, or fetches a link.

**Role:** This Unix CLI runs the published SDKs. It is a host-side tool, not a Blood engine or a browser SDK.

## Install

```sh
pnpm add @mayotray/cli
# or
npm install @mayotray/cli
```

For a local install, prefix the commands below with `pnpm exec` or `npx`.

Run `mayotray --version` (or `mayotray -V`) to print the installed CLI version. Run `mayotray --skill` (or `mayotray skill`) on its own to print the bundled agent skill to stdout. This is the exact Markdown from `.agents/skills/mayotray/SKILL.md`, including its frontmatter. Neither command needs a network connection, input file or checkout.

```sh
mayotray inspect close.xlsx
mayotray audit close.xlsx --partial --limit 10 --skip 10 --json
mayotray inspect contacts.csv --skip 50 --limit 10 --json
mayotray audit - --kind csv --partial < contacts.csv
mayotray inspect - --kind sheet.csv --delimiter ';' < grid.csv
mayotray inspect quarterly.pptx --partial --json
mayotray inspect report.json --kind pdf
mayotray render report.json --out report.pdf --json
mayotray render deck.slice.json --at 1 --pins trusted.json --out deck.pdf
mayotray inspect dispatch.n8n.json --partial --json
mayotray audit - --kind n8n < dispatch.n8n.json
mayotray trace dispatch.json --target run/order-1
mayotray impact dispatch.slice.json --at 1 --pins trusted.json --target node/send
mayotray preview dispatch.json --set '{"op":"startRun","runId":"order-2","atUtc":0,"payload":[]}'
mayotray inspect - --kind emulate < payments.json
mayotray trace payments.json --target route/stripe/confirm
mayotray impact payments.slice.json --at tag:release --pins trusted.json --target input/stripe/price
mayotray preview payments.json --set '{"op":"bindInput","service":"stripe","name":"price","value":{"kind":"i64Decimal","value":"5400"}}' --json
mayotray audit - --kind pptx < quarterly.pptx
mayotray inspect memo.docx --json
mayotray audit - --kind docx --partial --json < memo.docx
mayotray inspect tasks.ics --json
mayotray preview todos.json --set '{"op":"setStatus","todoId":"r1","status":"done"}' --time 1767312000000 --json
mayotray trace deck.json --target element/headline
mayotray impact deck.slice.json --at 1 --pins trusted.json --target theme/accent
mayotray preview deck.json --set '{"op":"setSlide","slide":{"id":"appendix","notes":"Draft"}}'
mayotray trace config.json --target finance.margin_bps
mayotray impact config.json --target '{"op":"removeEnum","layer":"org","id":"org.Role"}'
mayotray preview config.json --set '{"op":"set","assignment":{"layer":"app","key":"finance.margin_bps","value":{"kind":"decimal_bps","value":"500"}}}'
mayotray trace close.xlsx --cell 'Summary!D12' --depth 4
mayotray impact model.json --target A1
mayotray preview model.json --set 'A1=0'
mayotray preview model.json --set 'C1==SUM(A1:B1)'
mayotray audit - --kind ledger --json < journal.json
mayotray audit bookings.json --time 2024-03-10T00:00:00Z
mayotray audit orders.json --time 1772798400000
mayotray preview journal.json --set '{"op":"closePeriod","through":"2026-01-31"}'
mayotray trace orders.json --target '{"table":"orders","id":"o1"}'
mayotray audit - --kind sql --query '{"sql":"SELECT cents FROM sales"}' --json < sales.json
mayotray trace sales.json --target sales
mayotray impact sales.json --target orders
mayotray preview sales.slice.json --at 1 --pins trusted.json --set '{"op":"delete","table":"orders","id":"o1"}' --query '{"sql":"SELECT cents FROM sales"}'
mayotray impact warehouse.json --target '{"sku":"bolt","location":"east"}'
mayotray trace timeline.json --target '{"id":"intro","from":"timeline","at":35280000}'
mayotray impact timeline.json --target '{"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sourceIn":0,"sourceOut":35280000}'
mayotray preview timeline.json --set '{"op":"split","id":"intro","rightId":"outro","at":35280000}' --query '{"fps":{"num":24000,"den":1001},"sampleRate":48000,"rounding":"nearest"}'
mayotray verify close.slice.json --pins trusted.json --json
mayotray log close.slice.json --pins trusted.json --limit 5
mayotray diff close.slice.json 0..1 --pins trusted.json
mayotray replay close.slice.json --pins trusted.json
mayotray replay close.slice.json --restore --pins trusted.json
mayotray trace close.slice.json --at 1 --pins trusted.json --target cash
mayotray lineage publication.json --target deck
mayotray verify colors.slice.json --pins trusted.json
mayotray impact colors.slice.json --kind palette --at 1 --pins trusted.json --target swatch/warn
mayotray inspect clock.slice.json --kind timetravel --at 2 --pins trusted.json
mayotray preview clock.slice.json --at 2 --pins trusted.json --set '{"command":{"op":"advanceBy","elapsedMs":"86400000"}}'
mayotray trace links.slice.json --kind link --at 2 --pins trusted.json --target doc/deck
mayotray inspect color-request.json --kind palette
```

With A1 = 2, B1 = `=6/$A$1` and C1 = `=SUM(B1:B1)`, setting A1 to zero previews **three** affected cells and **two** new `#DIV/0!` errors. Exit status is 2. The input stays unchanged.

## Inputs and commands

`render` accepts an `@mayotray/pdf` document such as `{"kind":"layout","blocks":[{"kind":"text","text":"Quarterly review"}]}` or a native `doc`, `slides`, `ledger` or `sheet` snapshot. Use `--at` with trusted pins to render a verified historical snapshot. Only `render` writes a file: `--out` must be a new path, never `-`. Reports contain `counts.pages`, `counts.bytes` and the input digest, not the binary. `inspect` on a PDF document (or `inspect --kind pdf` on a native snapshot) measures without writing. Neither command imports existing PDFs or accepts `--partial`.

The CLI writes a private temporary file beside the destination, then publishes
the complete PDF with an exclusive hard link. This requires a filesystem that
supports hard links. A failed write leaves the output path free for a retry;
an existing destination is never replaced.

Pass a public SDK snapshot (the `.state` object from `host.read()`, not the whole result). Detection uses content except for CSV, which has no reliable signature. `--kind` asserts a kit name below, `xlsx`, `pptx`, `docx`, `n8n`, `ics`, `slice` or `brain`, or selects a CSV or PDF codec; with `--at` it asserts the selected kit. `mayotray --help` lists all valid kinds. Native snapshots work without history. `inspect` shows structure and counts, `audit` checks validation and invariants, and `trace` and `impact` accept `--target ID` or a JSON object. JSON selects and edits use the corresponding public SDK types, including tagged values and decimal strings.

`preview --set EDIT` takes one SDK edit as JSON (Sheet: `A1=input`, empty input clears, a second `=` starts a formula). A successful detached apply returns the native `diff` and a nested `audit` report for the resulting state. The audit checks **all** findings, including pre-existing ones, before paging. Refused edits have no resulting state or diff.

`--time` takes integer UTC epoch milliseconds or an ISO UTC timestamp with seconds and `Z`. For `audit`, `impact` and `preview` it is required by `calendar` and `workflow`, optional for `allocations`, `commitments`, `markdown`, `queue`, `rates`, `reconcile`, `timesheets` and `todos`, and not supported by `schedule`. Optional `--time` sets the SDK clock for preview edits, such as completion timestamps and `from_completion` recurrence in `todos`. Without it, those previews use the UTC epoch, except `commitments` uses the last event clock when available and `queue` uses the snapshot clock. Queue also uses `--time` as the SLA evaluation time; Rates uses it for `--query` when `asOfMs` is omitted. Structural targets and snapshot-only validation are unchanged by the flag. **Migration:** `--at` always selects history, even for a number.

| Kit | Audit | `trace` target → evidence | `impact` target → effects |
| --- | --- | --- | --- |
| `sheet` | Recalculation, errors and cycles | A1 or `Sheet!A1` (also `--cell`), static inputs and values | Cell, static readers. `--depth` 0–256, trace defaults to 16. |
| `calendar` | DST shifts and conflict pairs over 24h from `--time` | Event ID (initial local start) or `TraceQuery` → instance decision | Event/calendar/zone ID → windowed occurrences and conflicts, or proposal conflict delta with `--set` |
| `config` | Schema, bounds, enum references, seals and opaque secret handles | Key → effective value and provenance, then one step per layer | SDK edit as JSON → affected keys, conflicts and Link selectors |
| `ledger` | Posting, reversal and close rules, trial totals by currency | Account ID → balance explanation and postings; entry ID or close date → related entries and locks | Same IDs → structural posting, balance and period dependencies |
| `doc` | Publication refusals and fallbacks | Slot key → binding and resolved AST provenance | Slot key or node ID → structural block references |
| `diagram` | Measured scene geometry and references | `node/ID`, `edge/ID` or `group/ID` → target and upstream rows | Same targets → downstream references and enclosing groups, excluding the target |
| `slides` | Layout, geometry and binding findings | `deck`, `theme/KEY`, `master/ID`, `layout/ID`, `slide/ID`, `element/ID` or `slot/KEY` → upstream selectors | Same selectors → downstream dependencies |
| `workflow` | SLA warnings and breaches | Instance ID or event key → recorded events, approvals and declared guards, not a guard evaluation log | Instance/state/transition ID → candidate instances, approvals and SLA status |
| `pipeline` | Graph and run findings | `run/ID` or `step/RUN/NODE` → recorded events | `node/ID` or `field/KEY` → downstream nodes, sinks and active runs |
| `emulate` | API world findings | `route/SERVICE/ID`, `event/SERVICE/ID` or an edit as JSON → trace steps | `input/SERVICE/NAME` or a route → routes, collections, subscriptions and selectors |
| `graph` | Graph validation | Node ID → upstream lineage, roots and paths | Node ID → blast radius; both support `--depth` and `--query '{"edgeKinds":["feeds"]}'` |
| `table` | Schema, row and view validation | `{table,id}` or `{table,view}` → record and schema or view spec | `{table,id}` or `{table,column}` → candidate views. `--set` measures changes, optionally comparing `--query` QuerySpec result positions. |
| `facts` | Validation and derivation | Fact → engine explanation | Fact or rule ID → potential predicate dependencies; matching `--set` measures derived additions/removals |
| `plan` | Schedule conflicts | Task ID → timing, structural predecessors and critical edges, not a winning constraint | Task/resource ID (or `{taskId}` / `{resourceId}`) → baseline dependents; `--set` compares the whole schedule |
| `policy` | Vocabulary, rule and predicate findings | `Request` → decision, matched rule IDs, obligations, errors and predicate witnesses | `{requests: Request[]}` plus `--set EDIT` → only decisions that flip in this batch |
| `inventory` | Negative available stock on backorders, reorders, BOM shortages with `--query '{ "sku":"wheel","location":"east","units":"2" }'` | `{sku,location}` with optional `eventId`/`lotId` → stock, events and replayed shipment effects | `{sku,location}` → direct recipe consumers, BOM, reorders and optional `--set` effects. Recipe demand defaults to one; override with `--query '{"units":"2"}'`. |
| `search` | Config and documents, optional query check | Document ID plus `--query` Query → returned hit or absence in this window, not score attribution | Document ID or `config` and `--query` → result and facet deltas for `--set` (default deletion or config reset). No claims about other queries. |
| `sql` | Table and materialized view validation; optional `--query '{"sql":"SELECT ..."}'` returns columns in `header` and tagged cells in each item's `fields` | View name or `{"sql":"SELECT ..."}` → dependencies and plan steps | Table or view name → all directly and transitively dependent views |
| `video` | Timeline validation; optional `--query` with a render profile compiles ordered segments without opening media | `{id,from,at}` → exact tick on the opposite clock (`from` is `timeline` or `source`) | `{digest,sourceIn,sourceOut}` → intersecting clips with exact timeline ranges. Spans include the start and exclude the end; 35,280,000 ticks per second. |
| `allocations` | Schedule validation | Schedule ID → periods by revision, plan, posting count and termination | Schedule ID → current unposted periods |
| `commitments` | Journal validation; `--query '{"claimId":"ID"}'` checks claim compliance and returns leg standing | Agreement ID → recorded events | Agreement ID → current line positions |
| `markdown` | Parsed section, task and link validation | Section slug → ancestor path including the section | Section slug → descendant sections and tasks in that subtree |
| `queue` | First-response and resolution breaches as of `--time` | Queue item ID → record and SLA clock | SLA policy ID → clocks of items using the policy |
| `rates` | Catalog validation; `--query` with `op: "evaluateQuote"` or `"evaluateTax"` evaluates a quote or tax request | `table/TABLE`, `rule/TABLE/ID` or `tax/TABLE/ID` → all matching rule versions | Same targets → quote and tax selectors, including dependent compounding rules |
| `reconcile` | Open items with a nonzero balance | Reconciliation item ID → matching, unmatching and period-close evidence | Item ID → related items |
| `schedule` | Late assignments and unscheduled jobs | Job ID → job and assignment or unscheduled reason | Job ID → downstream assignment or unscheduled rows |
| `timesheets` | Period flags, such as invalid or missing punches | Worker ID → related journal events | Worker ID → job costs for the worker's cost codes |
| `todos` | List, section and task validation | Todo ID → ancestor path including the todo | Todo ID → descendant todos |
| `palette` | Color, version and lens validation | Record key from `inspect`, such as `lens/ID` or `swatch/ID` → the record and the definitions it uses | Same keys → swatches and lenses that use the record |
| `timetravel` | Clock validation | Clock or run ID → clock and, for a fork, its parent reference | Not supported, since a clock does not record dependents. Use `preview`. |
| `link` | Pending retries (warning) and dead letters (error) on enabled links | `link/ID` or `doc/ID` → upstream links with delivery cursors | Same targets → downstream links. Both walks follow enabled links only. |

### Saved documents and coordinate requests

`palette` and `timetravel` each name both a durable kit and a stateless calculation. The input decides which one runs:

- With `--at`, or when given a Palette snapshot, `--kind` asserts the durable kit, as it does for every other kit.
- Otherwise `inspect --kind palette` and `inspect --kind timetravel` take one request in the shape of that package's `tools.json`, such as `{"value":"#ff0","background":"#fff"}` for Palette. `inspect --kind history` is always stateless. These requests accept no other verb and no `--at`.

A TimeTravel Clock has no `engine` field, so a Clock file alone does not identify itself. Read it from a slice with `--at` and `--pins`: the trusted pins name the engine, and the measured build must match. All other snapshots must carry an `engine` that agrees with their pins. A conflicting label, a missing label or an unknown engine exits 2, including with `--restore`.

TimeTravel `preview --set` takes `command`, plus `events` or `calendarSample` when the command needs them. Omit `requestId` and `expectedStep`. Link `preview` only edits the registry. It never sends a delivery.

`--query` on audit also applies to preview. Plain `commitments` and `rates` audits report validation findings, not inventory rows; use `inspect` for exposure or table summaries. Explicit claim, quote and tax queries return their evidence even when validation succeeds. Structural candidates aren't measured runtime reads. Views do not expose individual aggregate contributions.

For iCalendar 2.0 (`--kind ics`), feeds containing `VTODO` and no `VEVENT` use `@mayotray/todos/vtodo`. `inspect` lists the imported tasks; `audit` validates the import. Both are strict unless `--partial` is passed to report supported omissions as structured `losses`.

Feeds with `VEVENT` continue to use the Calendar codec, including feeds that also contain `VTODO` (Calendar reports those task components as losses with `--partial`). Calendar `inspect` lists the original unfolded events and can display a timed event with no end as an instant. Calendar `audit` checks whether the feed imports as a detached snapshot, which requires a positive duration for timed events. `inspect --partial` and `audit --partial` show imported events and structured `losses` for omissions. Neither codec path expands recurrences or writes to live history.

Inventory accepts both journal-only snapshots and a checkpoint `opening` plus an active journal. `inspect` shows current `onHand`, `reserved` and `available` for bins referenced by opening lots, holds, policies or active events. Its `events` counts cover only the active journal. `audit` checks opening holds as well as new backorders; `impact` uses opening recipes until replaced. Try `mayotray preview warehouse.json --set '{"action":"checkpoint"}'` without changing the file.

Inventory `trace` replays active shipments from the opening, preserving lot costs and posting lines. A live `lotId` can return stock alone. A sealed `eventId` cannot supply an event or valuation (exit 2), even if its ID was retained. For that evidence, select a pre-checkpoint snapshot in retained history with `--at REV --pins FILE`.

Slides `preview --set` accepts one edit or a batch object `{"edits":[...]}`. Flow overflow exits 2 with a projected diff and `LayoutOverflow` rows in `audit.items`, including the slide, slot, axis and EMU deficit. No candidate is committed. Partial PPTX reports include category counts such as `counts["losses.tables"]` alongside the detailed losses.

Config `inspect` lists key names and types without assignment values. `impact` takes the edit in `--target`, not `--set`. If `org` has sealed `finance.margin_bps`, the app override above still previews the effective diff and post-change findings. An error in the proposed configuration exits 2 and leaves `audit.digest` null because there is no committable snapshot. Deprecated enum references are warnings (exit 0). Use only opaque `secret_ref` handles, never credentials. The CLI does not resolve handles; trace and diff output can include their key and scope.

For a `policy` snapshot with an `approve` permit rule and an `i64` attribute `sheet_margin`, compare the same request before and after removing the rule:

```sh
request='{"principal":"org.Role::Rep","action":"sales.Action::approve_quote","resource":{"kind":"enum_ref","value":"sales.Resource::Quote"},"context":[{"name":"sheet_margin","value":{"kind":"i64Decimal","value":"20"}}]}'
batch="{\"requests\":[$request]}"
edit='{"op":"removeRule","id":"approve"}'
mayotray inspect policy.json
mayotray audit - --kind policy --json < policy.json
mayotray trace policy.json --target "$request" --json
mayotray impact policy.json --target "$batch" --set "$edit" --json
mayotray preview policy.slice.json --at 1 --pins trusted.json --set "$edit" --query "$batch" --json
```

`trace` puts the decision and reason in the first item, followed by one item per rule step. **Exit 0 means the trace succeeded, not permission**: read `decision` (`allow`, `deny` or `require_approval`). Rejected inputs, including a tagged `errorCode` such as `#DIV/0!`, exit 2 with the denial proof. Only pass opaque `secret_ref` handles, never secret contents. `impact` reports zero-based request indices with `before` and `after` decisions. `preview` optionally takes the same batch via `--query`. A candidate that cannot be applied may still return a speculative diff and audit findings, with no flips and a null nested digest.

CSV files ending in `.csv` use `@mayotray/table/csv` by default. Use `--kind csv` (or `--kind table.csv`) for stdin or another extension. Table requires a unique, nonempty header. `--kind sheet.csv` uses `@mayotray/sheet/csv` and treats the first record as data. The delimiter defaults to comma; `--delimiter ';'` and `--delimiter tab` select semicolon and tab.

Both `inspect` and `audit` scan the entire CSV (up to 1 MiB, 10,000 records, 256 columns, 32,767 bytes per field) without importing a snapshot or evaluating formulas. `inspect` returns `header` and a page of `{row, fields}` strings with one-based data row numbers, excluding the header. `audit` returns counts without data rows. The digest covers the original bytes. A BOM or ragged row refuses by default; `--partial` discloses the codec's corrections as `losses` with `code`, `location` and `detail`, even outside the page (warning, exit 0). Malformed quoting, invalid Table headers, invalid UTF-8 and bounds violations still refuse (exit 2). Use the SDK to import and validate native state before working with history.

XLSX uses the public codec, full calculation tier, UTC epoch, seed `0` and `2026e`. Missing/stale formula caches require `--partial`: this reports a count and sample addresses in `losses`; calculation commands recompute from formulas. It cannot repair malformed archives, bypass codec limits or recover parts the codec rejects. Workbook formatting and other non-calculation features are outside the snapshot.

DOCX and PPTX support `inspect` and `audit` through `@mayotray/doc/docx` and `@mayotray/slides/pptx`. Import is strict by default. `--partial` allows only the codec's supported omissions, each disclosed in `losses` with `code`, `location` and `detail`. For example, Word comments require `--partial`; an invalid archive still fails. Losses alone are warnings; audit errors still exit 2, even off-page. The digest identifies the imported native snapshot, not the ZIP. For `trace`, `impact`, `preview` or pinned history, use a native `doc` or `slides` snapshot or slice. Slide coordinates and dimensions are integer EMUs (914,400 per inch).

`inspect` and `audit` recognize n8n workflow JSON by its `nodes` and `connections`. The `@mayotray/pipeline/n8n` codec refuses unsupported features by default; `--partial` reports supported omissions in `losses`. The digest covers the imported definition in a fresh native snapshot. Import never starts a run. Use a native `pipeline` snapshot or pinned history for the other verbs. Pipeline `preview --set` takes one edit or `{"edits":[...]}` for a batch with mocked completions. It lists proposed host commands and trace events without dispatching actions or waiting on timers. Command payloads and trace inputs may contain sensitive data.

For `emulate`, `inspect` reports counts only. `preview --set` takes exactly one SDK edit and uses the snapshot's explicit context, as does a hypothetical `trace --target EDIT`. Preview lists the simulated response, emitted events and trace steps. An HTTP rejection (status 400 or higher) exits 2 even if the response is off-page; an idempotent cache hit with a clean audit exits 0. Both leave the transaction unchanged. Use mock tokens only: request and event data can appear in arguments, history or output. The CLI never sends a request, verifies a webhook signature or delivers an event.

Sheet values come from Wasm. The public SDK has no runtime read log: `trace` and Sheet `impact` follow **static** A1 references, ranges, defined names and spill anchors. Conditional paths can over-report; dynamic and scoped references such as `INDIRECT` and `OFFSET` can be incomplete and produce a warning. Use `preview` to measure actual changes, not as proof of all potential dependencies.

## Output and exit codes

`--json` writes one newline-terminated, key-sorted `@mayotray/host` canonical JSON object to stdout, including on failure. Without it, successful reports use stdout and errors use stderr. Example:

```json
{"counts":{"cells":2,"cycles":0,"errors":1,"total":1},"digest":"211ac7df73916eead78ebd5794845679106379efeb2615b8990082b8cd70df5b","items":[{"cell":"Sheet1!B1","cycle":null,"error":"#DIV/0!","input":"=1/0"}],"losses":[],"ok":false,"omitted":0,"severity":"error","summary":"sheet · recalculated"}
```

`digest` identifies the canonical input state (not the hypothetical result), closing state for a proof, or inspected data for other formats. It is `null` for usage/errors without a report. Sheet numeric tuples preserve IEEE-754 bits. `counts.total` is before pagination; `omitted` includes skipped, depth-limited and off-page rows. Findings outside the page still determine exit status.

| Exit | Meaning |
| --- | --- |
| 0 | Clean or successful, including disclosed warnings (`ok: true`). |
| 1 | Usage, I/O, parse or runtime failure. |
| 2 | Domain refusal, audit finding, failing post-change audit, unsettled Cut or failed verification. |

Limits: 32 MiB per input including stdin, fatal UTF-8 decoding for text, JSON depth 32 and two million tokens, integer numbers only in native JSON (external n8n versions can be fractional), 100,000 reference work units, 256 DST probes, 256 backorder bins, 2 MiB per Calendar ICS feed and 8 MiB per VTODO ICS feed, 16 MiB output, `--skip 0 --limit 50` by default (limit 1–256). The same paging applies separately to preview and audit items. Native diffs aren't truncated; oversized output refuses. SDK frame, archive and domain budgets also apply.

## Trust Boundary

For a durable SDK host created using `compileBuild` and `requireBuild: true`, retain both `CommitPin`s independently from the history under test:

```js
const start = await host.pin("0");
const end = await host.pin();
const slice = await host.slice(start.tx, end.tx, end);
```

Save `canonical(slice)` as `slice.json` and `canonical({ start, end })` separately as `trusted.json`. `verify slice.json --pins trusted.json` checks both pins, commit hashes and parent links, patches and snapshot digests, then re-executes the recorded operations with measured, **installed** builds and compares states and diffs. Unknown builds fail closed. Never trust pins merely because they came with the input. Hashes are not signatures, authorization or proof of economic correctness.

### Local bundles and selectors

History checks use the standalone `@mayotray/brain` guest. The CLI loads Sheet only for a workbook, a Sheet slice or a Sheet codec, not for other engines' history.

`brain` wraps public SDK data. Supply a raw `ExecutableSlice`, or an object with **one** history field: `slice`, `slices: ExecutableSlice[]` (one chain per document), or `commits: Commit[]` in chronological order including the opening commit. The separate `--pins FILE` is `{start,end}` or `{bounds: [{start,end}, ...]}` in slice order. `inspect` without `--at` summarizes **unverified** evidence. Headers alone verify chain continuity, not state contents or execution.

- `log` checks pinned headers, then lists them and the supplied catalog. It does not infer a complete catalog from a slice. Optional `catalog` has `branches: [{name,head: CommitPin,fork?: CommitPin}]`, `cuts: [{name,proof: CutProof}]` and `tags: [{name,cut: name}]`. Supply `catalogDigest` in the pins file (lowercase SHA-256 of the canonical catalog). Members must match included history. Forks also check the branch genesis operation against the source pin.
- Add `--at SELECTOR --pins FILE` to **any** primitive verb. Select a tx or commit digest (optional `rev:` prefix), `branch:NAME`, `cut:NAME`, `cut:DIGEST` for a top-level proof, or `tag:NAME`. Use `--doc ID` to disambiguate a tx or Cut. The CLI checks the full header chain and re-executes the selected prefix; a missing/below-floor revision or a headers-only chain cannot produce a snapshot.
- `diff FILE A..B --pins FILE` accepts two selectors, including across forked documents of the same engine. After replaying both snapshots, it compares the SDK's canonical rows by `relation` and `key`. Adding an entity no longer marks unrelated entities as changed just because their snapshot array positions moved. Ordered journals can still use ordinal row keys when position is part of their format.
- `replay` returns `grade: "re-execute", assurance: "exact"` after detached replay on all supplied slices. It **never** falls back on failure. For any supported domain kit, explicit `--restore` checks canonical rows, patches, hashes and pins **without** measured operation replay and reports `grade: "restore", assurance: "degraded"` with a warning.

### Link and publication evidence

`verify` also accepts these fields alongside history, or as a standalone bundle:

- `cut: {state: LinkRegistry, members: CommitPin[]}` is a Host `CutProof`. Set `cutDigest` in the pins file using `await cutProofDigest(cut)`. Host checks the proof, including Link consistency and settlement. Every supplied closing pin must match a member. Legacy CLI v1 `cut: {schema:"mayotray.cli.cut/1", state, members:[{doc,tx,digest}]}` (also accepted without `schema`) verifies Link settlement and closing revisions only. Optional `cutDigest` binds that exact legacy shape; without it the registry is not externally authenticated.
- `uses: [{id,use,output}]` accepts `UseLog.publish` results with JSON outputs. Set `useIds` in the pins file to the exact trusted IDs and `inputPins: CommitPin[]` for inputs not covered by included history or the pinned Host Cut. Include superseded records. Verification checks content IDs, predecessor links, input pins and canonical output digests; it does not rerun the report renderer.

`lineage --target DOC|USE_ID|OUTCOME_ID` traces supplied evidence, not external authentication. Supply `cut`, `uses` (output optional), and/or `outcomes: [{id,node,delta?}]` with the winning delta. It reports candidate and winning edges, matching Use inputs, enabled bindings and delivery cursors; a missing winning delta fails closed. Unselected history isn't executed. `impact --target DOC` without `--at` instead follows potential downstream documents and Uses; commit, state and build digests also match Use inputs.

Bounds: 32 chains, 1,000 tail entries per slice, 1,024 commits overall, 64 entries per catalog list, 256 members per Cut, 1,024 bindings per registry, 256 Uses, 1,024 Use inputs and 256 Outcomes.

## Development

From the workspace root, `pnpm --filter @mayotray/cli... build` builds all dependencies. Run `node packages/cli/dist/main.js --help`, `pnpm --filter @mayotray/cli test`, and `pnpm --filter @mayotray/cli test:packed` (set `MAYOTRAY_BUN` to override `bun`). The packed test installs the CLI and public SDK tarballs in a temporary directory using an empty npm cache and offline mode, then checks exact streams and exit codes on both runtimes.
