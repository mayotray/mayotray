import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { calendarEvent, createDurableCalendar, localDateTime } from "@mayotray/calendar";
import type { CalendarKit, Edit, Occurrence, Snapshot } from "@mayotray/calendar";
import calendarTools from "@mayotray/calendar/tools.json" with { type: "json" };
import icsTools from "@mayotray/calendar/ics/tools.json" with { type: "json" };
import { exportIcs } from "@mayotray/calendar/ics";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { compileBuild, MemoryStorage, UseLog } from "@mayotray/host";
import type { CommitPin, Ctx, ExecutableSlice } from "@mayotray/host";
import hostTools from "@mayotray/host/tools.json" with { type: "json" };
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { codeMode } from "./code-mode.js";
import type { Descriptor } from "./code-mode.js";

const catalog: Descriptor[] = [...calendarTools, ...icsTools, ...hostTools];
const doc = "studio.schedule";
const actor = "studio-operator";
const auditName = "mayotray.calendar.audit";
const exportName = "mayotray.calendar.ics.exportIcs";
const verifyName = "mayotray.host.verify";
const ctx: Ctx = { clockMs: "1772352000000", seed: "11", timeZone: "UTC", tzVersion: "2026f" };
const window = { startMs: ctx.clockMs, endMs: "1772611200000" };
const page = { limit: 16, skip: 0 };
const date = { year: 2026, month: 3, day: 1 };
const entry = (id: string, hour: number, rrule: string | null = null): Edit => ({
  op: "upsertEvent",
  event: calendarEvent({ id, calendarId: "studio", start: localDateTime(date, hour), durationMs: "3600000", rrule }),
});

function checker(name: string) {
  const descriptor = catalog.find(tool => tool.name === name);
  assert.ok(descriptor, `Missing descriptor: ${name}`);
  const ajv = new Ajv2020({ strictTypes: false, strictTuples: false });
  const input = ajv.compile(descriptor.inputSchema);
  const output = ajv.compile(descriptor.outputSchema);
  return {
    input(value: unknown) { assert.ok(input(value), `${name}: ${ajv.errorsText(input.errors)}`); },
    output(value: unknown) { assert.ok(output(value), `${name}: ${ajv.errorsText(output.errors)}`); },
  };
}

function auditCalendar(kit: CalendarKit, state: Snapshot) {
  const { tx } = kit.validate({ state });
  const empty = kit.init({ ctx: { ...state.ctx, timeZone: "UTC" } }).state;
  const conflicts = kit.proposalDelta({ state: empty, target: state, ...window }).added;
  const shifts = kit.expand({ state, ...window })
    .flatMap((occurrence: Occurrence) => {
      const trace = kit.trace({ state, eventId: occurrence.eventId, recurrenceId: occurrence.recurrenceId });
      return trace.reason === "shifted" ? [{ kind: "shift", occurrence, trace }] : [];
    });
  const findings = [...conflicts.map(pair => ({ kind: "conflict", pair })), ...shifts];
  const rows = findings.slice(page.skip, page.skip + page.limit);
  return { tx, clean: findings.length === 0, rows, total: findings.length, omitted: findings.length - rows.length };
}

export async function runScenario() {
  const wasm = compileBuild(loadCalendarWasm());
  const brain = createBrain({ wasm: loadBrainWasm() });
  const calendar = createDurableCalendar(wasm, {
    doc, actor, brain, storage: new MemoryStorage(), requireBuild: true,
    authorize: request => request.doc === doc && request.actor === actor,
    sampleContext: () => ctx,
    sampleRecordedAtMs: () => ctx.clockMs,
  });
  const { kit } = calendar;
  await calendar.create({ requestId: "genesis" });
  const start = await calendar.pin();
  const snapshots = new Map<string, Snapshot>();
  const artifacts = new Map<string, Uint8Array>();
  const proofs = new Map<string, ExecutableSlice<Snapshot>>();
  const uses = new UseLog();
  const auditContract = checker(auditName);
  const verifyContract = checker(verifyName);
  const previewContract = checker("mayotray.calendar.preview");
  const exportContract = checker(exportName);

  function audit(state: Snapshot) {
    auditContract.input({ source: { kind: "snapshot", snapshot: state }, window, ...page });
    const result = auditCalendar(kit, state);
    auditContract.output(result);
    return result;
  }

  async function verify(end: CommitPin) {
    const bounds = { start, end };
    const sliceRef = `slice:${end.commitDigest}`;
    const proof = proofs.get(sliceRef);
    assert.ok(proof, "Unknown proof handle");
    verifyContract.input({
      source: { kind: "history", document: doc, at: { kind: "revision", id: end.tx }, proofRef: sliceRef },
      sliceRef, bounds, execution: "re-execute", builds: [{ buildDigest: end.buildDigest, wasmRef: "local:calendar-wasm" }],
      ...page,
    });
    const { revision, grade } = await calendar.reexecute(proof, bounds);
    const result = { verified: true, rows: [{ kind: "slice", status: "verified", revision, grade }], total: 1, omitted: 0 };
    verifyContract.output(result);
    return result;
  }

  function stageExport(state: Snapshot) {
    exportContract.input({ source: { kind: "snapshot", snapshot: state }, window, partial: true, ...page });
    const { bytes, losses } = exportIcs(kit, { state, window, partial: true });
    assert.ok(bytes.byteLength <= 64 * 1024 && losses.length <= page.limit, "Export budget exceeded");
    const bytesRef = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    exportContract.output({ bytesRef, losses, total: losses.length, omitted: 0 });
    return { bytes, handle: { bytesRef, losses } };
  }

  async function executeBatch(requestId: string, edits: Edit[]) {
    assert.ok(edits.length > 0 && edits.length <= 16, "Batch limit exceeded");
    const { revision, state } = await calendar.read();
    previewContract.input({ source: { kind: "snapshot", snapshot: state }, window, ctx, edits, ...page });
    const preview = kit.apply({ state, baseTx: revision.tx, ctx, edits });
    const postAudit = audit(preview.state);
    previewContract.output({ diff: preview.diff, audit: postAudit });
    if (!postAudit.clean) return { status: "refused" as const, audit: postAudit };

    const staged = stageExport(preview.state);
    await calendar.apply({ requestId, baseTx: revision.tx, ctx, edits });
    const { revision: committed, state: next } = await calendar.read({ at: preview.state.tx });
    assert.deepEqual(next, preview.state, "Committed snapshot must match its accepted preview");
    const pin = await calendar.pin(committed.tx);
    const snapshotRef = `snapshot:${pin.stateDigest}`;
    const sliceRef = `slice:${pin.commitDigest}`;
    proofs.set(sliceRef, await calendar.slice(start.tx, pin.tx, pin));
    snapshots.set(snapshotRef, next);
    artifacts.set(staged.handle.bytesRef, staged.bytes);
    return { status: "applied" as const, revision: committed, audit: postAudit, snapshotRef, pin, artifact: staged.handle };
  }

  async function publishSchedule(snapshotRef: string, pin: CommitPin) {
    const state = snapshots.get(snapshotRef);
    assert.ok(state && snapshotRef === `snapshot:${pin.stateDigest}`, "Unknown or mismatched snapshot handle");
    const result = audit(state);
    assert.ok(result.clean, "Schedule has unresolved findings");
    const verification = await verify(pin);
    const { bytes, handle } = stageExport(state);
    const { id: useId, output } = await uses.publish({ report: "studio.ics", inputPins: [pin] }, () => ({
      output: bytes,
      builds: [pin.buildDigest],
      checks: { audit: result, verification, losses: handle.losses },
    }));
    const record = await uses.get(useId);
    assert.equal(`sha256:${record.outputDigest}`, handle.bytesRef);
    artifacts.set(handle.bytesRef, output);
    return { status: "ready" as const, revision: verification.rows[0]!.revision, artifact: handle, useId };
  }

  const applied = await executeBatch("schedule-studio", [
    { op: "createCalendar", calendar: { id: "studio", name: "Studio" } },
    entry("standup", 9, "FREQ=DAILY;COUNT=2"),
  ]);
  assert.equal(applied.status, "applied");
  assert.ok(applied.artifact.losses.some(loss => loss.code === "RecurrenceMaterialized"));
  const refused = await executeBatch("overbook-studio", [
    { op: "createCalendar", calendar: { id: "overflow", name: "Overflow" } },
    entry("collision", 9),
  ]);
  assert.equal(refused.status, "refused");
  assert.ok(refused.audit.rows.some(row => row.kind === "conflict"));
  assert.deepEqual(await calendar.pin(), applied.pin, "A rejected batch commits none of its edits");
  assert.equal(artifacts.size, 1, "A rejected batch publishes no artifact");

  const passthrough = new Map<string, () => Promise<unknown>>([
    [auditName, async () => audit(snapshots.get(applied.snapshotRef)!)],
    [verifyName, () => verify(applied.pin)],
  ]);
  const code = codeMode(catalog, passthrough);
  assert.deepEqual(code.search("mayotray.calendar.audit").map(tool => tool.name), [auditName]);
  assert.deepEqual(code.search("mayotray.host.verify").map(tool => tool.name), [verifyName]);
  assert.deepEqual(code.search("exportics").map(tool => tool.name), [exportName]);
  await assert.rejects(code.execute("[\"node:fs\"]"), /CapabilityDenied/);
  await assert.rejects(code.execute("process.exit(1)"), SyntaxError);
  const execution = await code.execute(JSON.stringify([auditName, verifyName]));
  const deliverable = await publishSchedule(applied.snapshotRef, applied.pin);
  assert.deepEqual(deliverable.artifact, applied.artifact);
  assert.deepEqual(await calendar.pin(), applied.pin, "Passthrough and publication do not mutate native state");
  return {
    report: {
      discovered: [auditName, verifyName, exportName],
      execution, deliverable, batch: { applied, refused },
    },
    artifact: artifacts.get(deliverable.artifact.bytesRef)!,
  };
}
