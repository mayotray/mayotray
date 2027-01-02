# @mayotray/calendar

Use this when you need the same calendar answer in a preview, a replay, and production—not when you need a calendar app. Expand wall-time or solar series, ask what state is active, find busy intervals, and try booking edits before committing. The caller supplies the clock, time-zone data, holidays and acceptance model. The engine never fetches a forecast, learns from invitations or operates a device.

**Role:** Calendar is a primitive (`kind: "primitive"` in the MIT npm package manifest). The browser-clean root accepts Wasm bytes or a compiled module; `/node` reads the installed `@mayotray/calendar/wasm/calendar.wasm`.

## Install

```sh
pnpm add @mayotray/calendar @mayotray/host
# or
npm install @mayotray/calendar @mayotray/host
```

For the durable example, add `@mayotray/brain` if you need a Brain Wasm module.

## First checkable answer

```js
import { calendarEvent, createCalendar, localDateTime } from "@mayotray/calendar";
import { loadCalendarWasm } from "@mayotray/calendar/node";

const calendarBytes = loadCalendarWasm();
const calendar = createCalendar(calendarBytes);
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state: empty } = calendar.init({ ctx });
const { state } = calendar.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [
    { op: "createCalendar", calendar: { id: "billing", name: "Billing" } },
    { op: "upsertEvent", event: calendarEvent({
      id: "close", calendarId: "billing", durationMs: "3600000",
      start: localDateTime({ year: 2025, month: 1, day: 31 }, 9),
      rrule: "FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3",
    }) },
  ],
});
const occurrences = calendar.expand({
  state, startMs: String(Date.UTC(2025, 0, 1)), endMs: String(Date.UTC(2025, 3, 1)),
});
console.log(occurrences.map(({ recurrenceId }) => recurrenceId.date.day)); // [31, 28, 31]
```

Pass Wasm bytes or a compiled `WebAssembly.Module`. The SDK never fetches or reads a file itself. In a browser, you can fetch the asset your app serves; at the edge, pass an imported module or bytes. The package also exports `@mayotray/calendar/wasm/calendar.wasm` for asset-aware bundlers.

Snapshots and query results are plain JSON values. UTC instants and durations are canonical decimal millisecond strings; revision numbers are decimal strings as well. Event starts, exception IDs, and holiday dates are civil date records, not `Date` objects. `calendarEvent` defaults to UTC, busy, `policy: "reject"`, and no recurrence or exceptions.

## Worked Edge-Case Examples

| If you intend… | Try this check |
| --- | --- |
| Close on the last calendar day, not the 31st when it exists | The example above returns Jan 31, Feb 28, and Mar 31 in 2025. Remove `BYMONTHDAY=-1` and extend the window to June: the same `COUNT=3` returns Jan 31, Mar 31, and May 31. Neither rule means last **business** day. |
| Keep meetings at 09:00 in their own cities | Register pinned `America/Chicago` and `Europe/London` bytes with `{ op: "registerZone", zone: tzifZone(id, bytes) }`. In 2024, Chicago 09:00 becomes 15:00Z on March 9 and 14:00Z on March 10. London 09:00 becomes 09:00Z on March 30 and 08:00Z on March 31. |
| Choose what a repeated local hour means | With those Chicago rules, Nov 3, 2024 at 01:30 resolves to 06:30Z with `first` and 07:30Z with `second`. `reject` refuses it. A new event at 02:30 on March 10 is refused even with `first`: there is no matching instant. |
| Move an instance without losing its identity | `overrideOccurrence` uses the **original** local `recurrenceId`; expansion returns that ID even at the replacement start. A `null` replacement cancels it. `addException` excludes the original occurrence, including any replacement. |
| Advance one working day across a holiday | With `workweek: ["mo", "tu", "we", "th", "fr"]` and July 4, 2025 in a named holiday set, advancing from Thursday July 3 by `+1` returns Monday July 7. `-1` from Monday returns Thursday; `0` returns the supplied date as-is. |
| Schedule directly after a meeting | Busy 09:00–10:00 and a proposal starting at 10:00 do not conflict. Intervals are half-open; `freeBusy` merges touching busy intervals and clips the result to the requested window. `busy: false` events do not block availability. |

`findConflicts` checks a proposed busy event against busy events across the snapshot and excludes the same event ID. Supply the desired set of `calendarIds` to `freeBusy` when you need availability for specific calendars only. `proposalDelta` instead compares conflict pairs **within** each person's or room's calendar.

### Is the heat on during vacation?

Continue from `empty` and `ctx` above. Pass the same pinned TZif bytes to each calendar that uses Chicago. `start` names a local time; `durationMs` is elapsed time. Saturday midnight to Monday midnight across this spring-forward weekend is **47 hours**, not 48.

```js
import { tzifZone } from "@mayotray/calendar";

const chicago = "America/Chicago";
const march = (day, hour = 0, minute = 0) => localDateTime({ year: 2027, month: 3, day }, hour, minute);
const utc = (day, hour = 0, minute = 0) => String(Date.UTC(2027, 2, day, hour, minute));
const setup = (id, event) => calendar.apply({
  state: empty, ctx, baseTx: "0", edits: [
    { op: "registerZone", zone: tzifZone(chicago, chicagoBytes) },
    { op: "createCalendar", calendar: { id, name: id } },
    { op: "upsertEvent", event: calendarEvent({ calendarId: id, zone: chicago, ...event }) },
  ],
}).state;
const home = setup("home", {
  id: "heat", start: march(13, 8), durationMs: "52200000", rrule: "FREQ=WEEKLY;BYDAY=SA,SU",
  state: { set: { thermostat: "heat:21" } },
});
const family = setup("people", {
  id: "break", title: "Vacation", start: march(13), durationMs: "169200000", busy: false,
});
const policy = {
  state: home, sources: [{ calendar: "family", state: family }],
  defaults: { thermostat: "setback:17" },
  rules: [{ match: { calendar: "family", title: "Vacation" }, set: { thermostat: "eco:15" }, priority: 100 }],
};
const { thermostat } = calendar.activeAt({ ...policy, instantMs: utc(13, 14, 30) }).state;
// 08:30 CST: eco:15, decidedBy: priority, by: family/break; self/heat comes second.
const page = calendar.nextTransitions({ ...policy, afterMs: utc(13), untilMs: utc(15, 5) });
// Six starts/ends, two effective changes: Sat 06:00Z eco:15 → Mon 05:00Z setback:17.
```

Without the family source the answer at 08:30 is `heat:21`. `busy: false` (`TRANSP:TRANSPARENT`) keeps the family free, **not** the thermostat. State covers `[startMs,endMs)`. A moved occurrence inherits its event's `state` unless `instance.state` replaces it. A cancellation asserts nothing. An external fact can also assert state: `external: [{ calendar: "weather", uid: "rain", startMs, endMs, state: { set: { sprinkler: "off" }, priority: 200 } }]`. Sources are snapshots, not network lookups; pin and authorize them separately.

All specified `match` fields must agree. `calendar` is `"self"` or the source/external name; `uid` is the event ID. Title and category compare exactly after trimming and lowercasing, never by substring. There are no implicit rules. Each key returns `{ value, decidedBy, by, contenders }`:

1. Higher signed `priority` wins (default 0), then later **actual** start.
2. Ties use self, sources in order, then external calendars in first-seen order; within one, UID, nominal recurrence ID, own state, then rules in array order. `by.rule` is zero-based or `null`.
3. `decidedBy` is `priority`, `start`, `order`, `only` or `default`. Defaults have no source. A key with no assertion or default disappears; its change reports `value: null`.

`nextTransitions` uses `(afterMs,untilMs]` and includes all ties at the cut, ends before starts. `active` and `transitions[].occurrence` index `occurrences`; `state` is the starting state, `stateChanges` contains only effective changes. While `complete` is false, resume with `afterMs: page.nextMs` and the same `untilMs`. The search horizon is 366 days, `n` defaults to 10 (1,000 with `untilMs`), max 1,000 before ties. Limits include 16 sources, 4,096 external occurrences, 64 rules, 1,000 simultaneously active occurrences, 16 keys per assertion/defaults, printable ASCII keys up to 64 bytes and string values up to 256 bytes.

### Solar days and a polar night

```js
const porch = setup("home", {
  id: "porch", start: march(13, 2, 30), durationMs: "60000", rrule: "FREQ=DAILY",
  solar: { at: "sunset", offsetMinutes: -30, lat: 41.8781, lon: -87.6298, durationMinutes: 5 },
  busy: false, state: { set: { porch: "on" } },
});
calendar.trace({ state: porch, eventId: "porch", recurrenceId: march(14, 2, 30) });
// Solar event 23:55:47Z; light on 23:25:47Z–23:30:47Z, despite the nominal 02:30 gap.
calendar.solarTimes({
  state: empty, date: { year: 2027, month: 12, day: 21 }, zone: "+01:00", lat: 69.6492, lon: 18.9553,
  events: ["sunrise", "civilDawn", "civilDusk"],
});
// Tromsø: alwaysBelow for sunrise, civil dawn 09:31:03 and dusk 13:53:08 local.
```

RRULE, RDATE, EXDATE and overrides use **nominal** IDs, not the calculated instant. COUNT selects nominal dates, including polar omissions. A concrete override replaces the solar timing. Offsets are elapsed minutes (±720); `durationMinutes` overrides the base elapsed duration. `calendarEvent` and `solarTimes` accept numbers or decimal strings; snapshots and raw frames use decimal strings (up to six fractional digits) to preserve the host's integer-only JSON contract.

The NOAA calculation selects the solar day whose transit falls on the requested local date. Tromsø's May 17 sunset is **after** midnight on May 18; May 18 itself has no sunset (`alwaysAbove`). No crossing means no instance: `trace` reports `noSolarEvent` and `solar.none`. `solarTimes` returns up to 366 days, one row per date and requested event, defaulting to sunrise, sunset, solarNoon, and civil, nautical and astronomical dawn/dusk. Zenith angles are 90.833°, 96°, 102° and 108°. Instants round to seconds. This is not a prediction of observed light through terrain, weather or unusual refraction.

### A boiler isn't a meeting

For a Chicago series starting `march(13, 2, 30)` with `FREQ=DAILY;COUNT=2`, the default `gap: "skip"` puts the second meeting on **March 15 at 02:30**. `gap: "shift"` runs the boiler on **March 14 at 03:30** (`08:30Z`), preserving the nominal 02:30 ID. Shifts use the actual gap, not a hard-coded hour. The default still refuses an explicit nonexistent DTSTART or replacement; `policy` handles repeated hours independently. Use UTC instants for timers.

`calendar.scheduleNextAfterCompletion({ state: home, zone: chicago, completedMs: utc(12, 8, 30), days: 3 })` returns March 15 **07:30Z**, the same local 02:30 after the offset changes. It adds civil days to the supplied completion, not to the last planned date. This read creates no event and changes no RRULE. It defaults to `first` and `shift`; `skip` refuses a missing target rather than inventing a completion.

### Rank Chicago/London/Kolkata, then dry-run the edits

Use one calendar per person or room. For this example `teamState` has the six IDs below, pinned Chicago/London zones, Alex's 07:00–09:00 Chicago ops review on March 16 and Sam's tentative (`busy: true, tentative: true`) 14:00–15:00 London hold.

```js
const request = {
  meetingId: "sync", startMs: utc(16, 14), endMs: utc(16, 16),
  durationMs: "2700000", stepMs: "1800000", distinct: false, allowTentative: true,
  participants: [
    { calendarId: "alex", zone: chicago, basePpm: 950000, multipliers: { backToBack: 700000 } },
    { calendarId: "priya", zone: "+05:30", basePpm: 950000, burdenPpm: 123000,
      hours: { startMinute: 420, endMinute: 1320 } },
    { calendarId: "sam", zone: "Europe/London", optional: true, basePpm: 800000,
      multipliers: { tentative: 400000 } },
  ],
  rooms: [{ calendarId: "booth", capacity: 2 }, { calendarId: "hudson", capacity: 4 },
    { calendarId: "lake", capacity: 12 }],
};
const { proposals } = calendar.proposeSlots({ state: teamState, ...request });
const { edits, startMs, endMs } = proposals[0];
const preview = calendar.dryRunProposal({ state: teamState, edits, startMs, endMs });
// preview.delta.newHard === 0; preview.delta.newSoft === 0. No write to teamState.
```

| Chicago / London / Kolkata | Required ppm | Optional expected ppm | Why |
| --- | ---: | ---: | --- |
| 10:00 / 15:00 / 20:30 | 902500 | 800000 | Hudson fits. Priya finishes 45 minutes before closing; burden 123000. |
| 09:30 / 14:30 / 20:00 | 902500 | 320000 | Sam's tentative hold multiplies 800000 by 0.4. |
| 09:00 / 14:00 / 19:30 | 631750 | 320000 | Also adds 45 minutes to Alex's two-hour run. |

`people[].reasons` includes `feature`, `detail` and `factorPpm`. US and UK clocks switch on different Sundays: the gap is five hours instead of six. `dstWeek` checks pairwise offsets a week either side and a four-week bracket for the middle of a mismatch. A relative offset change is a signal, not a prediction of a decline.

- Required busy time blocks; optional `busy` scores zero by default. `tentative` blocks required people unless `allowTentative`; optional tentative time defaults to zero unless allowed. A participant's `schedule: { holidaySets, workweek }` blocks required closures unless `scoreClosures`. `closed` and `outsideHours` default to zero. Hours are **soft** local minutes; UTC is the default zone. Other factors default to 1000000: `earlyEdge`/`lateEdge` inside one hour, `nearBuffer` under ten minutes, `backToBack` over two hours with gaps ≤5 minutes, and `dstWeek`.
- Supply `basePpm` (default 1000000), `burdenPpm` (default 0) in 0–1000000, multipliers in 0–10000000. Products use integer limbs, round once half-up to ppm and clamp each person's result. Rank by product of required ppm (independence assumption), sum of optional ppm, then **lower** accumulated edge/outside/closed burden, then earliest. No float ranking or learned history. Rooms use smallest free capacity ≥ `headcount` (default all invitees), then ID.
- Limits: 31 days, 10,000 grid candidates, 64 participants, 64 rooms, up to 20 results (default three, non-overlapping unless `distinct: false`). At least one required person. A booking uses UTC even in repeated hours; it creates one busy event per person and chosen room (`meetingId:calendarId`), tentative for optional people. Existing IDs are refused.
- `dryRunProposal` applies edits on a detached fork. `proposalDelta({ state, target, startMs, endMs })` lists added/resolved pairs and hard/soft counts; an overlap involving a tentative event is soft. Only the given window is inspected. The durable version below uses `branchAt` / `withEdits` instead of writing a fork. Proposing never reserves a room.

### Import an iCalendar feed

The optional browser-clean `@mayotray/calendar/ics` boundary converts UTF-8
bytes to a **detached revision-zero snapshot**. It never merges a feed into
live history. Use the existing Calendar kit and explicit `ctx` from above:

```ts
import { importIcs, exportIcs } from "@mayotray/calendar/ics";

const feed = new TextEncoder().encode([
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//example.org//Office closures//EN",
  "BEGIN:VEVENT", "UID:closed-2027@example.org", "DTSTAMP:20270101T000000Z",
  "DTSTART;VALUE=DATE:20270315", "DTEND;VALUE=DATE:20270317",
  "SUMMARY:Office closed", "LOCATION:Main office", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n"));
const { snapshot, losses } = importIcs(calendar, { bytes: feed, ctx, calendarId: "office" });
calendar.validate({ state: snapshot }); // { tx: "0" }
console.log(snapshot.events[0].durationMs, losses); // "172800000", []
const artifact = exportIcs(calendar, { state: snapshot });
const roundTrip = importIcs(calendar, { bytes: artifact.bytes, ctx });
```

The guest parses exactly one `VCALENDAR` (version 2.0, Gregorian, absent
method or `PUBLISH`), CRLF or LF lines, space/tab folding, escaped TEXT and
quoted `TZID` parameters. `calendar.importIcs({ text, ctx, calendarId?, zones?,
partial? })` accepts decoded text and returns the same `{ snapshot, losses }`.
No caller clock, locale, or zone is inferred from the machine.

- Each `VEVENT` requires a unique master `UID` (up to 128 UTF-8 bytes)
  and a valid `DTSTART`. The default calendar ID is `import`;
  `X-WR-CALNAME` names it, and `X-MAYOTRAY-CALENDAR` preserves an exported
  event's calendar ID. `SUMMARY`, `DESCRIPTION` and `LOCATION` map to
  `title`, `description` and `location` (512, 32,768 and 1,024 bytes).
  `CATEGORIES`, `TRANSP`, confirmed/tentative/cancelled `STATUS`, and the
  exported state, solar, gap and fold extensions are supported. A cancelled
  master is retained but does not expand or assert state. Treat imported
  assertions as untrusted data, not permission to take an action.
- `VALUE=DATE` uses an exclusive `DTEND`, default one day. The native
  `allDay` flag preserves date semantics on rule export. Expansion places
  these days at UTC midnight, not the viewer's midnight. Timed events need
  a positive `DURATION` or an exclusive `DTEND` in the start zone or UTC.
  Civil days/weeks and elapsed hours/minutes/seconds are distinct across
  DST. A recurring civil-day duration in a variable-offset zone is refused
  rather than silently converted to fixed elapsed time.
- UTC `Z`, `±HH:MM`, explicit `zones` (native `Zone[]`) and exact IANA
  names are supported. Caller pins take precedence; otherwise a named zone
  is materialized into the snapshot from the embedded public-domain IANA
  [2026f](https://data.iana.org/time-zones/releases/tzdata2026f.tar.gz)
  data, including backward links. `ctx.tzVersion` remains a caller label.
  No external lookup or platform-specific alias matching occurs. A single
  fixed `STANDARD` can define a custom ID. Other `VTIMEZONE` declarations
  are checked against registered transition offsets and, for recurring
  changes, paired annual month/weekday rules. Arbitrary transition programs
  are not compiled. Unknown or conflicting zones never default to UTC.
- The native RRULE subset below applies; date-only `UNTIL` is inclusive.
  Repeated and comma-separated `RDATE`/`EXDATE` are sorted. If a wall-time
  event uses `gap: "skip"`, an explicit `RDATE` in a daylight-saving gap
  refuses strict import; partial import drops only that value and reports
  an `InvalidDate` loss on its source line. `RRULE`-generated dates
  still skip gaps without spending `COUNT`. `X-MAYOTRAY-GAP:SHIFT` and
  solar timing retain the nominal `RDATE`. Detached
  `RECURRENCE-ID` moves or cancellations can precede their master. The
  guest verifies original instance membership. Distinct override metadata,
  `RANGE=THISANDFUTURE` and period-valued dates are not representable.
  Export expresses cancellations as exclusions. `PRODID` and `DTSTAMP`
  describe the exchange, not the native event; export regenerates them.

Strict import refuses unsupported features or invalid records with
`CalendarError("InvalidIcs")` and `details.loss`. Opt in to `partial: true`
to review `{ code, location, detail }[]` before accepting anything.
`/lines/7` means physical line 7, counting from one before unfolding.
Partial mode drops unsupported properties (including `ATTENDEE`, `CREATED`
and `LAST-MODIFIED`) or entire unsupported components such as `VALARM` and
`VTODO`, skips invalid events or overrides, and reports each loss.
It binds floating times to `X-WR-TIMEZONE` or `ctx.timeZone` with a loss;
it does not invent a duration or downgrade a broken rule to a one-off.
Invalid UTF-8, unmatched component boundaries, unsupported calendar scales
or scheduling methods and exhausted budgets still refuse. Bounds: 2 MiB
input and native snapshot each, 65,536 bytes per unfolded line, 131,072
physical lines, depth 8, 8,192 event components including overrides,
4,096 master events, 64 zones, 1,024 overrides per event and 8,192 losses.

### Export for rules or display

Use the same optional boundary to export iCalendar bytes:

```ts
import { exportIcs } from "@mayotray/calendar/ics";

const { bytes, losses } = exportIcs(calendar, {
  state: porch,
  window: { startMs: utc(13), endMs: utc(16) },
  partial: true,
});
```

Rule export (no window) preserves CRLF folding and emits
`X-MAYOTRAY-STATE;VALUE=TEXT` and `X-MAYOTRAY-SOLAR;VALUE=TEXT` with escaped
JSON. Unfold and unescape TEXT before parsing. Fixed offsets include
`VTIMEZONE`; a referenced named TZif zone relies on a client registry
(`NamedZoneRequiresRegistry`). Independently, for wall-time events using
`gap: "skip"`, partial rule export drops each explicit `RDATE` in a local
time gap and reports `NonexistentRdate` at `/events/<i>/rdates/<j>`. A matching
zone registry alone cannot make those values importable. `RRULE`, `EXDATE`,
and nominal `RDATE` values for shift and solar timing are unchanged.
A client ignoring extensions sees the nominal schedule.

A window emits one concrete UTC `VEVENT` per overlapping occurrence, with
full intervals and stable `id#nominal` UIDs. It reports loss of recurrence
rules, exceptions and overrides (`RecurrenceMaterialized`), solar rules
(`SolarMaterialized`), and local time zones (`LocalTimeMaterialized`) where
applicable. Each loss has `code`, `location` (a JSON Pointer into the source
snapshot), and `detail`. The default refuses known losses with `LossyExport`;
use `partial: true` only when that projection is acceptable. Malformed input,
subsecond dates or durations that the export cannot represent, and limits
(including a 366-day window) still refuse. This exports events, not a backup
of calendar or holiday catalogs.

`calendar.exportIcs({ state, window? })` retains its string output and
legacy zone and window policies, but refuses a skipped-gap `RDATE` with
`NonexistentLocalTime` rather than silently emitting it. Use the optional
boundary for partial bytes and losses. `@mayotray/calendar/ics/tools.json` describes both
directions for hosts: store bytes and snapshots separately and page only
the reported losses.

## Durable revisions

```js
import { createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableCalendar } from "@mayotray/calendar";

const durable = createDurableCalendar(calendarBytes, {
  doc: "billing", actor: "billing-agent",
  brain: createWasmBrainPort(brainModule),
  storage: new MemoryStorage(),
  authorize: ({ actor }) => actor === "billing-agent",
  sampleContext: () => ctx,
});

await durable.create({ requestId: "create-billing" });
await durable.apply({
  requestId: "publish-billing", baseTx: "0",
  edits: [{ op: "createCalendar", calendar: { id: "billing", name: "Billing" } }],
});
console.log((await durable.snapshot()).revision.tx); // "1"
```

Here `calendarBytes` and `ctx` are supplied as in the first example. `brainModule` is a separately loaded Brain-capable Wasm module, e.g. the compiled `@mayotray/brain/wasm/mayotray_brain.wasm`; the calendar guest does not contain Brain. `MemoryStorage` is for previews and tests. Supply a persistent `StorageAdapter` and application authorization for production. Reopening with the same adapter/doc restores state; reuse the original `requestId` **with the same intent** to retrieve the same canonical JSON receipt. `read`/`snapshot` and domain queries accept `at` for historical reads. `undo` and `revertTo` publish a new forward revision; `fork` starts a new document at revision `"0"`. `changesSince` shows tagged calendar, event, holiday-set, and zone changes.

On a durable team calendar, `const { revision, proposals } = await team.proposeSlots(request)` pins the basis. Pass the chosen `edits`, `startMs`, `endMs`, `at: revision.tx` and explicit `ctx` to `team.dryRunProposal`. Inspect `delta` and `continuation`, then use the **same** edits and context with `team.apply({ requestId, baseTx: revision.tx, edits, ctx })` only once authorized. A stale base fails instead of silently rebasing. A preview is not a permission to commit.

`await durable.importIcs({ text, at, calendarId, partial })` returns
`{ revision, snapshot, losses }` using that revision's context and zone
pins, without writing. After review, commit only approved native edits
(`registerZone`, `createCalendar`, `upsertEvent`) with `baseTx: revision.tx`.
Resolve UID collisions before applying; an upsert can replace an existing
event. Do not put the original feed bytes in the journal.

For strict history, pass `compileBuild(calendarBytes)` from `@mayotray/host` as the Wasm input to `createDurableCalendar`. Its options forward `requireBuild`, `archive`, and `resolveKit`. Use `durable.reexecute(slice, { start, end })` with trusted commit pins for replay without live writes.

## Install the Blood library

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_calendar --name mayotray.calendar github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

The engine checks schedules, conflicts and projections against supplied time, zone and event data. It cannot verify a live booking, forecast or permission. The host owns trusted build and commit pins, authenticated authorization, durable storage, transport and any external action.

## Verified to Do What?

| Checked | Not claimed |
| --- | --- |
| The Blood `0.0.30` release build has zero Wasm imports and the expected `mayotray_run` ABI. The SDK runs that artifact; it does not implement recurrence in JavaScript. | A signature, attestation, or sandbox audit of arbitrary caller-provided Wasm. Audit and pin the exact bytes you deploy. The host, adapter, and your loader have their own access. |
| SDK tests execute month-end recurrence, moved and excluded occurrences, date math, half-open conflicts, and Chicago/London offsets and fold/gap examples with fixed TZif bytes. | Full iCalendar interoperability, all possible RRULEs, a live tzdb, or automatic DST/holiday updates. `UTC` and explicit `±HH:MM` are built in; other rules require a registered zone. `ctx.tzVersion` is a caller label, not a check of the provenance or freshness of TZif bytes. |
| The guest bounds work and rejects malformed data and stale revisions. It returns `CalendarError` refusals, including the failing edit index when the engine can identify one. | A recommendation about whether an event should recur, whether to pick the first or second fold, whether someone is available in real life, or whether a booking should be made. The engine neither reserves resources nor sends invitations. |
| With a real Brain guest the test checks exact retry receipts, a fresh host reopening the same store, historical reads, fork, and forward undo. | Persistence from `MemoryStorage`, a certification of arbitrary adapters, or authorization beyond the policy supplied by the caller. |
| The Vacation example, state override inheritance, tied paging, shifted boiler and rolling completion run through the packaged guest. | An actuator, an automatic subscription to source changes, or a rolling RRULE. |
| `pnpm --filter @mayotray/calendar verify:parity` compares native Blood and raw Node/Bun Wasm response bytes, and checks 26,280 events across eight locations in 2027 against Astral 3.2 (29 s maximum difference; 1,846 matching missing crossings). | An ephemeris guarantee outside those points. The test uses explicit offsets and the same zenith definitions; near tangency, tiny angle changes can remove a crossing. |
| Tests check the three-city ranking, holiday closures, exact rounding, UTC repeated-hour edits, new and resolved conflicts, and matching durable preview/commit digests. | A calibrated likelihood model, rescheduling invitations or cross-document reservations. |
| Rule export tests decode custom JSON after UTF-8 line folding, and a solar window checks real UTC starts and ends. | Lossless round trips through clients that drop extensions or use different zone data. |

The supported RRULE subset is `DAILY`, `WEEKLY`, `MONTHLY`, or `YEARLY` with `INTERVAL`, `COUNT` or UTC `UNTIL`, `BYDAY`, `BYMONTHDAY`, `BYMONTH`, `BYSETPOS`, and `WKST` subject to the engine's combination rules. Queries are bounded (at most 3,660 days and 10,000 occurrences); reduce the search window on `LimitExceeded`. Register TZif v2/v3 bytes for named time zones and keep them with the data/revision you expect to replay.

Within the monorepo, `pnpm --filter @mayotray/calendar... build` builds the package and its workspace dependencies. Then `pnpm --filter @mayotray/calendar test` runs the SDK checks. The separate parity command needs Blood 0.0.30, Node 24, Bun 1.4 and `uv` for the Python oracle; none are guest dependencies. The DST test fixtures use public-domain IANA tzdata 2026f compiled with `zic -b slim -r @1706745600/@1735689600` or `-r @1798761600/@1830297600`; they cover the worked dates, not the full history of either zone.
