import { createBrain } from "@mayotray/brain";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { calendarWasmUrl, createDurableCalendar } from "@mayotray/calendar";
import {
  canonical, compileBuild, MemoryStorage, parseCanonical,
} from "@mayotray/host";
import type { Ctx, ExecutableSlice, ReplayGrade, SliceBounds, Tx } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import type { ProposedSlot } from "@mayotray/calendar";
import { createWorkbook } from "@mayotray/sheet";
import type { Snapshot as WorkbookSnapshot } from "@mayotray/sheet";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { bookingInquiry, gapRecurrence, projectMetrics, roster, staffingPlans, toIso, utc, window, zone } from "./studio.js";
import { formulaDependencies, mapMetrics, metricsRange, readOperations, workbookSetup } from "./workbook.js";

const calendarDoc = "lakeside.schedule";
const sheetDoc = "lakeside.operations";
const actor = "lakeside-operator";
const calendarCtx: Ctx = { clockMs: utc(13), seed: "27", timeZone: "UTC", tzVersion: "2026f" };
const sheetCtx: Ctx = { ...calendarCtx, tzVersion: "2026e" };
const metricSource = { named: { namespace: "calendar", key: "studio-window" } };
const mappingVersion = "lakeside-operations/1";

function describeSlot({ startMs, endMs, allRequiredPpm, optionalExpectedPpm, people, room }: ProposedSlot) {
  return { start: toIso(startMs), end: toIso(endMs), allRequiredPpm, optionalExpectedPpm, people, room };
}

export async function runScenario() {
  const load = async (url: URL | undefined) => {
    assert(url, "Expected a packaged Wasm URL");
    return compileBuild(await readFile(url));
  };
  const [calendarModule, sheetModule, linkModule, brainModule] = await Promise.all([
    load(calendarWasmUrl),
    load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))),
    load(linkWasmUrl),
    load(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ]);
  const link = createLink(linkModule);
  const storage = new MemoryStorage();
  const brain = createBrain({ wasm: brainModule });
  const common = { actor, brain, storage, requireBuild: true };
  const calendar = createDurableCalendar(calendarModule, {
    ...common, doc: calendarDoc,
    build: "calendar-sheet-ops/calendar", sampleContext: () => calendarCtx,
    sampleRecordedAtMs: () => calendarCtx.clockMs,
    authorize: request => request.actor === actor && request.doc === calendarDoc,
  });
  const sheet = createWorkbook({
    ...common, module: sheetModule, doc: sheetDoc,
    build: "calendar-sheet-ops/sheet", sampleContext: () => sheetCtx,
    sampleRecordedAtMs: () => sheetCtx.clockMs,
    authorize: request => request.actor === actor && request.doc === sheetDoc,
  });
  const { kit: cal } = calendar;
  const { kit: sheetKit } = sheet;
  let registry = link.add(link.init(), {
    id: "calendar-operations", source: { doc: calendarDoc, element: metricSource },
    target: { doc: sheetDoc, element: metricsRange }, mode: "push", enabled: true, transform: mappingVersion,
  }, formulaDependencies(sheetDoc));

  await calendar.create({ requestId: "open-calendar" });
  await sheet.create({ requestId: "open-workbook" });
  await calendar.apply({
    requestId: "publish-roster", baseTx: "0", edits: roster, txMeta: { cause: "event", reason: "Published March duty roster" },
  });
  await sheet.apply({ requestId: "install-financial-model", baseTx: "0", edits: workbookSetup });

  function planned(sourceRev: Awaited<ReturnType<typeof calendar.head>>) {
    const source = { sourceDoc: calendarDoc, sourceRev, changes: [{ element: metricSource }] };
    const { deliveries } = link.plan({ state: registry, ...source });
    assert.equal(deliveries.length, 1);
    const delivery = deliveries[0]!;
    assert.equal(delivery.action, "deliver");
    assert.equal(delivery.link.target.doc, sheetDoc);
    assert.equal(delivery.link.transform, mappingVersion);
    return { source, delivery };
  }

  async function propagate(after: Tx) {
    const { changes } = await calendar.changesSince({ tx: after });
    const [entry] = changes;
    assert.ok(changes.length === 1 && entry && entry.diff.changedInputs.some(change => change.kind === "event"),
      "a schedule commit changed the inputs");
    const { state, revision: sourceRev } = await calendar.read({ at: entry.tx });
    const sourcePin = await calendar.pin(entry.tx);
    assert.equal(sourcePin.stateDigest, sourceRev.digest);
    const metrics = projectMetrics(state, cal.expand({ state, ...window }));
    const { source, delivery } = planned(sourceRev);
    const edits = mapMetrics(link, delivery.link.target.element, metrics);
    await sheet.apply({
      requestId: delivery.requestId, baseTx: (await sheet.head()).tx, edits,
      txMeta: { cause: "derived", inputTags: { mapping: mappingVersion }, evidenceRefs: [sourcePin.commitDigest] },
    });
    const { state: workbook, revision: targetRev } = await sheet.snapshot();
    const outcome = { targetRev, targetTx: targetRev.tx, requestId: delivery.requestId, mappingVersion };
    registry = link.recordDelivery({ state: registry, linkId: delivery.link.id, sourceRev, outcome: { kind: "applied", ...outcome } });
    const receipt = { sourceRev, ...outcome };
    assert.deepEqual(registry.cursors[0]?.lastApplied, receipt);
    assert.deepEqual(link.plan({ state: registry, ...source }).deliveries, [], "a settled change is not due again");
    return { metrics, finances: readOperations(sheetKit, workbook), delivery: receipt };
  }

  const before = await propagate("0");
  const { revision: original, state: beforeState } = await calendar.read();
  const calendarStart = await calendar.pin(original.tx);
  const sheetStart = await sheet.pin();
  const occurrences = cal.expand({ state: beforeState, ...window });
  const daylightShifts = occurrences.filter(o => o.eventId === "shift-riley");
  assert.deepEqual(daylightShifts.map(o => o.startMs), [utc(13, 14), utc(14, 13), utc(16, 13)]);
  const gap = cal.trace({ state: beforeState, eventId: "shift-night-check", recurrenceId: gapRecurrence });
  assert.ok(gap.exists && gap.reason === "shifted");
  assert.equal(gap.startMs, utc(14, 8, 30));
  assert.equal(gap.endMs, utc(14, 9, 30));
  const { result, best, closed } = bookingInquiry(cal, beforeState, occurrences);
  const opening = await calendar.branchAt(original);
  const preview = await opening.withEdits({ edits: best.edits, ctx: calendarCtx });
  const safe = cal.proposalDelta({ state: beforeState, target: preview.state, ...window });
  assert.equal(safe.newHard + safe.newSoft, 0);
  assert.deepEqual(await calendar.pin(), calendarStart, "proposing and previewing do not reserve the slot");
  await calendar.apply({
    requestId: "authorize-northside-assessment", baseTx: original.tx, edits: best.edits, ctx: calendarCtx,
    txMeta: { cause: "decision", reason: "Accept the highest-ranked conflict-free booking" },
  });
  assert.deepEqual(await calendar.head(), preview.revision, "the authorized booking matches its preview");
  const live = await propagate(original.tx);
  assert.deepEqual(before.metrics, {
    scheduledMinutes: 1560, weekendEmployeeMinutes: 1080, contractorMinutes: 0, bookedMinutes: 60, bookedSlots: 1, operatingDays: 3,
  });
  assert.deepEqual(live.metrics, { ...before.metrics, bookedMinutes: 120, bookedSlots: 2 });
  assert.deepEqual(before.finances, {
    scheduledHours: 26, utilizationBasisPoints: 385, laborCostCents: 105_000,
    billableRevenueCents: 70_000, grossMarginCents: -35_000, grossMarginBasisPoints: -5000,
  });
  assert.deepEqual(live.finances, {
    scheduledHours: 26, utilizationBasisPoints: 769, laborCostCents: 105_000,
    billableRevenueCents: 140_000, grossMarginCents: 35_000, grossMarginBasisPoints: 2500,
  });

  const calendarEnd = await calendar.pin();
  const sheetEnd = await sheet.pin();
  const calendarBounds: SliceBounds = { start: calendarStart, end: calendarEnd };
  const sheetBounds: SliceBounds = { start: sheetStart, end: sheetEnd };
  const calendarProof = await calendar.slice(calendarStart.tx, calendarEnd.tx, calendarEnd);
  const sheetProof = await sheet.slice(sheetStart.tx, sheetEnd.tx, sheetEnd);
  const replayed = await Promise.all([
    calendar.reexecute(calendarProof, calendarBounds),
    sheet.reexecute(sheetProof, sheetBounds),
  ]);
  const [replayedCalendar, replayedSheet] = replayed;
  assert.deepEqual(replayedCalendar.revision, live.delivery.sourceRev);
  assert.deepEqual(replayedSheet.revision, live.delivery.targetRev);
  assert.deepEqual(readOperations(sheetKit, replayedSheet.state), live.finances);
  for (const [slice, bounds] of [[calendarProof, calendarBounds], [sheetProof, sheetBounds]] as const) {
    assert.equal(slice.tail[0]?.commit.header.parentCommitDigest, bounds.start.commitDigest);
    assert.equal(slice.tail[0]?.commit.commitDigest, bounds.end.commitDigest);
  }
  const targetCommit = sheetProof.tail[0]!.commit;
  assert.equal(targetCommit.header.txMeta.cause, "derived");
  assert.deepEqual(targetCommit.header.txMeta.evidenceRefs, [calendarEnd.commitDigest]);
  const sheetJournal = await sheet.changesSince({ tx: sheetStart.tx });
  const recomputed = sheetJournal.changes.flatMap(change => change.diff.recomputedDependents)
    .map(({ row, col }) => ({ row, col }));
  for (const row of [15, 17, 18, 19]) assert.ok(recomputed.some(cell => cell.col === 2 && cell.row === row));

  const calendarBranch = await calendar.branchAt(replayedCalendar.revision);
  const sheetBranch = await sheet.branchAt(replayedSheet.revision);
  assert.deepEqual(calendarBranch.state, replayedCalendar.state);
  assert.deepEqual(sheetBranch.state, replayedSheet.state);
  const registryBefore = canonical(registry);
  const alternatives = [];
  for (const plan of staffingPlans) {
    const candidate = await calendarBranch.withEdits({ edits: plan.edits, ctx: calendarCtx });
    const { state } = candidate;
    const conflicts = cal.proposalDelta({ state: calendarBranch.state, target: state, ...window });
    const metrics = projectMetrics(state, cal.expand({ state, ...window }));
    const { delivery } = planned(candidate.revision);
    const workbook = await sheetBranch.withEdits({ edits: mapMetrics(link, delivery.link.target.element, metrics), ctx: sheetCtx });
    const finances = readOperations(sheetKit, workbook.state);
    alternatives.push({
      id: plan.id, staffingFeasible: conflicts.newHard === 0, conflicts, metrics, finances,
      marginDeltaCents: finances.grossMarginCents - live.finances.grossMarginCents,
      calendarRevision: candidate.revision, workbookRevision: workbook.revision,
    });
  }
  const [contractor, trimShift] = alternatives;
  assert.ok(contractor?.staffingFeasible && trimShift && !trimShift.staffingFeasible);
  assert.deepEqual(contractor.metrics, {
    ...live.metrics, scheduledMinutes: 1680, contractorMinutes: 120, bookedMinutes: 180, bookedSlots: 3,
  });
  assert.deepEqual(trimShift.metrics, {
    ...live.metrics, scheduledMinutes: 1320, bookedMinutes: 180, bookedSlots: 3,
  });
  assert.equal(contractor.finances.grossMarginCents, 93_000);
  assert.equal(contractor.conflicts.newSoft, 0);
  assert.equal(trimShift.finances.grossMarginCents, 117_000);
  assert.equal(trimShift.conflicts.newHard, 1);
  assert.equal(trimShift.conflicts.added[0]?.calendarId, "riley");
  assert.ok(trimShift.conflicts.added.some(pair => [pair.eventId, pair.otherEventId].includes("parts-intake")));
  assert.deepEqual(await calendar.pin(), calendarEnd);
  assert.deepEqual(await sheet.pin(), sheetEnd);
  assert.equal(canonical(registry), registryBefore, "counterfactual deliveries cannot advance live Link cursors");

  const state = replayedCalendar.state;
  const ics = cal.exportIcs({ state, window });
  const eventCount = [...ics.matchAll(/^BEGIN:VEVENT\r$/gm)].length;
  assert.equal(eventCount, cal.expand({ state, ...window }).length);
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n"));
  assert.match(ics, /UID:job-northside:riley#20270314T150000\r\n/);
  assert.match(ics, /DTSTART:20270314T083000Z\r\n/);
  assert.doesNotMatch(ics, /RRULE|TZID|DTSTART:20270315/);
  const workbook = canonical(replayedSheet.state);
  const workbookHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(workbook));
  assert.equal(Buffer.from(workbookHash).toString("hex"), sheetEnd.stateDigest);
  const readBack = parseCanonical(workbook) as WorkbookSnapshot;
  assert.deepEqual(sheetKit.validate({ state: readBack }), { tx: sheetEnd.tx });
  assert.deepEqual(readOperations(sheetKit, readBack), live.finances);
  assert.ok(readBack.cells.some(cell => cell.row === 18 && cell.col === 2 && cell.kind === "formula" && cell.input === "=B17-B16"));

  const xlsx = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
  const workbookXlsx = new Uint8Array(xlsx.export(replayedSheet.state));
  assert.deepEqual([...workbookXlsx.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
  const imported = xlsx.import(workbookXlsx, sheetCtx);
  assert.deepEqual(imported, { snapshot: replayedSheet.state, staleFormulaCells: [] });
  assert.deepEqual(readOperations(sheetKit, imported.snapshot), live.finances);

  const proofSummary = <S>(slice: ExecutableSlice<S>, bounds: SliceBounds, grade: ReplayGrade) => ({
    grade, start: bounds.start, end: slice.end, verifiedTransactions: slice.tail.length,
  });
  return {
    report: {
      scenario: "Lakeside mobile bike service",
      reportingWindow: { start: toIso(window.startMs), end: toIso(window.endMs), zone },
      gap: { nominalLocal: "2027-03-14T02:30:00", actualStart: toIso(gap.startMs), reason: gap.reason },
      holiday: { date: "2027-03-15", feasibleSlots: closed.feasible },
      booking: {
        basis: original, searched: result.searched, ranked: result.proposals.map(describeSlot),
        accepted: describeSlot(best), conflicts: safe,
      },
      before, live: { ...live, recomputed }, alternatives, recommendedStaffing: contractor.id,
      verification: {
        calendar: proofSummary(calendarProof, calendarBounds, replayedCalendar.grade),
        workbook: proofSummary(sheetProof, sheetBounds, replayedSheet.grade),
        derivedFromCalendarCommit: targetCommit.header.txMeta.evidenceRefs,
        unchangedAfterScenarios: true, materializedEvents: eventCount, workbookFormulaErrors: 0, xlsxRoundTrip: true,
      },
    },
    artifacts: { "schedule.ics": ics, "workbook.json": workbook, "workbook.xlsx": workbookXlsx },
  };
}
