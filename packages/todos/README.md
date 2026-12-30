# @mayotray/todos

An experimental, storage-independent **primitive** for lists, kanban sections,
subtasks, checklists and recurring work. The same pure Blood engine runs in a
browser, a Worker, Node or Bun. It does not schedule resources or run timers.

## Install

```sh
pnpm add @mayotray/todos
# or
npm install @mayotray/todos
```

## End-of-month field report

```ts
import { createTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";

const kit = createTodos({ wasm: loadTodosWasm() });
const ctx = { clockMs: "1706803200000", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.apply({
  ...kit.init({ ctx }), baseTx: "0", ctx,
  edits: [
    { op: "upsertList", list: { id: "field", name: "Site visits" } },
    { op: "upsertSection", section: { id: "queue", listId: "field", name: "Queue", rank: "A" } },
    { op: "createTodo", todo: {
      id: "report", listId: "field", sectionId: "queue", title: "File report",
      assignee: "pat", labels: ["monthly"], dueAtMs: "1706702400000",
      recurrence: { kind: "monthly", mode: "from_due", interval: "1", remainingCount: 2 },
      checklist: [{ id: "figures", text: "Verify figures", done: false }],
      externalRefs: [{ kind: "note", id: "visit/24" }],
    } },
    { op: "createTodo", todo: { id: "photos", parentId: "report", listId: "field", title: "Attach photos" } },
  ],
});
const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [
  { op: "setStatus", todoId: "photos", status: "done" },
  { op: "toggleChecklistItem", todoId: "report", itemId: "figures" },
  { op: "setStatus", todoId: "report", status: "done" },
] });
const { items } = kit.query({ state: next.state, status: "open", label: "monthly" });
// One new report due 2024-02-29 12:00 UTC ("1709208000000"), figures unchecked.
// Completing that occurrence produces the next report due 2024-03-31 12:00 UTC.
const { nodes } = kit.tree({ state: next.state, listId: "field" });
const counts = kit.summary({ state: next.state, asOfMs: ctx.clockMs });
```

The root accepts bytes or a compiled module. The optional Node loader reads
`@mayotray/todos/wasm/todos.wasm`. Times and recurrence intervals are canonical
signed 64-bit decimal **strings**; counts and priority are bounded JSON integers.
`ctx.clockMs` supplies the completion timestamp. No ambient time is read.

## Edits and ordering

`apply` executes an ordered batch atomically at `baseTx`, returning a new
snapshot and `MutationDiff`. Each edit also has a single-command method:
`kit.setStatus({ state, baseTx, ctx, todoId, status })`, for example.
`validate` checks an imported snapshot; `fork` resets its transaction to zero.
`transition` refuses state replacement with `AppendOnly`. Correct history with
forward edits. `TodosError` extends `HostError`; conflicts carry `headTx`,
cycles carry the exact closed `path`, and domain limits include
`{ reason, observed, limit }`.

- `upsertList` replaces a list (`archived` defaults to false); `archiveList`
  accepts `archived: false` to restore it. `upsertSection` takes a list and a
  rank. `deleteSection` requires `policy: "reject"` for nonempty refusal or
  `"move"` to append its todos, in order, to the unsectioned lane.
- `createTodo` starts open at priority 0 with empty labels and checklist.
  `updateTodo` applies a `patch` of content fields, replacing arrays and maps.
  Use `clear: ["dueAtMs", "recurrence"]` to remove optional values, not null.
  `deleteTodo` requires `"cascade"` for the subtree or `"orphan"` to promote
  its immediate children to roots. Parents must be in the same list.
- `reorderTodo` places a todo before `beforeId`, after `afterId`, between two
  adjacent anchors, or last without anchors. Positions are within a list and
  section, independent of ancestry. `sectionId` and `parentId` preserve
  membership when omitted; `""` clears either. Ranks are unique per lane,
  ordered by ASCII, and use base-62 fractional keys. A drop in the current slot
  preserves its rank. If no midpoint fits in 64 bytes the destination lane is
  re-spaced, preserving order, and its changed rows are included in the diff.
- `moveTodo` takes a destination `listId` and the same position fields as
  `reorderTodo`. Across lists, an omitted `parentId` or `sectionId` means root
  or unsectioned, respectively. Moving to a different list or section brings
  the whole subtree into the destination lane, retaining its parent links
  below the moved root. Descendants already in that lane keep their positions
  unless it needs re-spacing; other descendants append in source section-ID
  and rank order. IDs, completion stamps and recurrence links are preserved.
- `addChecklistItem` appends `{ id, text, done }`. Address items by `todoId`
  and `itemId` for `toggleChecklistItem`, `updateChecklistItem` (text),
  `removeChecklistItem` or `reorderChecklistItem` (zero-based final `index`).
- `setStatus` accepts `open`, `in_progress`, `done`, `cancelled`. Leaving
  `done` clears the completion stamp. Entering `done` emits at most one new
  occurrence, never another while a successor exists, even if either todo
  moves to a different list. Reopening does not retract the successor. Its ID is derived from
  transaction and ordinal, skipping collisions. `recurringFromId` preserves
  provenance even after deletion, reserving the predecessor ID while referenced.
  The new todo retains content, parent, section and schedule lead time, resets
  checklist flags and does not duplicate subtasks.

Recurrence advances one positive interval from the prior due time (`from_due`,
requires `dueAtMs`) or the supplied completion clock (`from_completion`).
`daily` and `weekly` use UTC days, `interval_ms` uses milliseconds, and
`monthly` and `yearly` use the UTC calendar and preserve the time of day.
`anchorDay` (1–31) clamps only when the target month is too short; the next
occurrence keeps the original anchor. `anchorMonth` (1–12) sets the target
month for `yearly` or a `monthly` interval that is a multiple of 12. New
calendar rules in `from_due` mode default omitted anchors from `dueAtMs` on
creation or when replacing the rule. An existing snapshot without anchors
still uses the base day and month; `from_completion` uses the completion
date unless explicit anchors override it.
`untilMs` is inclusive. `remainingCount` is the number of **future**
occurrences: zero stops; each successor receives one less. No catch-up loop
runs. Arithmetic overflow refuses the entire batch.

## Views and persistence

`query` combines optional `listId`, `sectionId`, `parentId`, `status`,
`assignee`, `label`, `externalRef`, `dueBeforeMs`, `dueAfterMs` and
`overdueAsOfMs` filters. Use `""` for no section, parent or assignee. Due
bounds are strict. Overdue means open or in progress with a due time before
the supplied instant. Archived lists are hidden unless `includeArchived`.
Order is list ID, section rank (unsectioned first), section ID, todo rank,
then todo ID. Pass `nextCursor`
as `cursor` with the same filters and snapshot; the cursor is the last emitted
ID. `limit` defaults to 100 and may be 1–500.

`tree` returns flat preorder `nodes` with `depth` (root 0), descendant
`subtaskTotal`/`subtaskDone` and `checklistTotal`/`checklistDone` for the
entire subtree including the node. `summary` includes archived lists and
counts every todo once, with `""` for unassigned. These are projections, not
additional persisted tables.

`toRows` and `fromRows` use one row per list, section and todo plus the
transaction header. `projectPatch({ before, state, diff })` looks up touched
IDs in sorted snapshots, omitting unchanged rows. Toggling a checkbox or an
ordinary drag writes only its todo and the transaction header. Successful
batches with no net row changes still advance `tx` and write the header, but
emit no changed inputs or dependent selectors. A cross-list move reports both
affected trees. Link selectors
use namespace `mayotray.todos`: `list/<id>`, `section/<id>`, `todo/<id>`,
and dependent `tree/<listId>` and `summary`. Resolve `externalRefs` and keep
observation cursors separately in the host.

`createDurableTodos({ wasm, store })` forwards strict host options including
`requireBuild`, archive and build resolution. Use `compileBuild(bytes)` from
`@mayotray/host` for measured replay. The wrapper supports `query`, `tree`
and `summary` at an optional `at` transaction, `pin`, `slice`, detached
`reexecute(slice, { start, end })` and continuation branches.
The offline CLI supports `inspect`, `audit`, `trace` and `impact` (target a
todo ID), and `preview` (supply a JSON edit). `@mayotray/todos/tools.json`
includes these five verbs and the three views as data-only schemas.

## Task interchange

Use the optional, browser- and Worker-safe `@mayotray/todos/vtodo` and
`@mayotray/todos/todotxt` subpaths to exchange tasks without loading Wasm or a
file API in the codec. Both exporters accept a validated snapshot and return
`{ text, losses }`; both importers take a string and return `{ state, losses }`.
The imported snapshot starts at transaction `"0"` with ranks assigned from the
input order. Validate it with the engine before using it as a new board.

```ts
import { exportVtodo, importVtodo } from "@mayotray/todos/vtodo";
import { exportTodoTxt, importTodoTxt } from "@mayotray/todos/todotxt";

const calendar = exportVtodo(state, { stampMs: "1798588800000", partial: true });
console.log(calendar.losses);
const imported = importVtodo(calendar.text);
kit.validate({ state: imported.state });

const taskFile = exportTodoTxt(state, { partial: true });
const restored = importTodoTxt(taskFile.text);
kit.validate({ state: restored.state });
```

Conversions are strict by default. Set `{ partial: true }` to accept the
listed omissions or substitutions in `losses` (`{ location, detail }` per
item). Malformed input, over-limit input, and unresolvable parent links
still throw `TodoInterchangeError` with `code`, `location` and `detail`.
The codecs exchange a task projection, not revision history or backups:
empty lists/sections, display names distinct from IDs, archived flags,
checklists, recurrence provenance, external references and arbitrary
metadata require partial export. IDs and lane order survive; exact rank
strings and the source transaction do not. Input is bounded to 8 MiB of
UTF-8 and 8,192 tasks, with separate line, field and snapshot limits.

**VTODO** uses RFC 5545 `VCALENDAR`/`VTODO`, CRLF and 75-octet folding.
`SUMMARY`, `DESCRIPTION`, `STATUS`, `DUE`, `DTSTART`, `COMPLETED`,
`CATEGORIES` and `RELATED-TO;RELTYPE=PARENT` carry core task fields.
Priority `0` is unspecified; RFC priorities `1–2`, `3–4`, `5–6` and `7–9`
map to todos priorities `4`, `3`, `2` and `1`. UIDs that are not native IDs
receive stable aliases within the file, keeping the original UID for
re-export. `DTSTAMP` uses the supplied whole-second `stampMs`, or the Unix
epoch for deterministic export. `DATE` imports at midnight UTC; floating
times require partial mode and are interpreted as UTC. Named zones are
refused rather than guessed. `X-MAYOTRAY-*` properties carry list, section,
assignee and subsecond precision. `CREATED` and non-native UIDs use reserved
task metadata keys.

`RRULE` supports due-based `DAILY`, `WEEKLY`, `MONTHLY` and `YEARLY`, with
`INTERVAL`, `COUNT` or `UNTIL`, and supported `BYMONTHDAY`/`BYMONTH`
anchors. `COUNT` includes the current instance; the native count is future
instances only. A positive month day is imported as a clamping anchor
(e.g. January 31, February 28, March 31), rather than skipping short months;
the exporter expresses that clamp with `BYMONTHDAY` and `BYSETPOS=-1`.
The codec does not invent `DTSTART` for tasks with only a due date. Recurrence
exceptions, rich scheduling rules and other components are not applied.
Give each CalDAV resource the tasks and any parent UIDs that are meant to
round-trip together; the codec does not make CalDAV requests.

**todo.txt** uses `(A)` through `(D)`, `x`, UTC completion and creation
dates, and `+list +section` (the section is optional). `@context` supplies
labels; `assignee:` distinguishes an assignee from a label. `due:`, `rec:`,
`id:`, and `parent:` are supported, and omitted IDs are assigned
deterministically without colliding with explicit IDs. In `rec:+1m`, `+`
means from the previous due date; `rec:1m` means from completion. Additional
`key:value` fields preserve in-progress/cancelled status, exact milliseconds,
recurrence anchors and bounds, and titles or labels that would otherwise
look like syntax. Clients that ignore extensions still see the standard
task, priority, projects, labels and date prefixes. Notes are only supported
by VTODO.

## Limits and installation

IDs, assignees and metadata keys match `[A-Za-z0-9_.-]{1,64}`. IDs are
unique within each entity kind, and checklist IDs within their todo. Limits:
256 lists, 1,024 sections, 8,192 todos, depth 32, 128 checklist items, 32
labels and 32 external references per todo, 16 metadata entries, 256 edits
and 16,384 re-spaced peers per batch. Names, titles, item text and metadata
values are bounded at 512 UTF-8 bytes, labels at 128, reference IDs at 256,
notes at 8,192. Priority is 0–4; remaining count is 0–1,000,000,000.
Snapshots and cumulative spawned rows each have a 4 MiB budget. ABI v1
limits frames to 8 MiB and 500,000 nodes.

Blood installation form (use a checkout until a release includes the package;
the existing v0.2.0 tag predates this addition):

```sh
blood pkg add --path blood/mayotray_todos --name mayotray.todos github:mayotray/mayotray@v0.2.0
```

After building, `pnpm --filter @mayotray/todos bench` measures warm raw Wasm
query and reorder calls on 5,000 todos across 20 lists. It verifies each
response byte-for-byte and reports median latency after ten warmups, plus
linear-memory high water.

## Trust Boundary

The engine checks structure, arithmetic and deterministic replay inputs. It
does not authenticate identities, prove task completion, fetch external
references or deliver reminders. The host supplies trusted time, authorizes
edits, verifies pins, durably stores history and controls external delivery.
