import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, createSession, MemoryStorage } from "@mayotray/host";
import { createDurableLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurablePalette } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";
import { createDurableTimeTravel } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";

const hash = value => createHash("sha256").update(canonical(value)).digest("hex");
const mismatch = "Expected matching engine and pins";

/** Hash a changed anchor again, so only the engine check can refuse it. */
function forge({ anchor }, change, engine = anchor.commit.header.engine) {
  const state = structuredClone(anchor.state);
  change(state);
  const header = { ...anchor.commit.header, engine, stateDigest: hash(state) };
  const commitDigest = hash(header);
  const { doc, tx, buildDigest, stateDigest } = header;
  const pin = { doc, engine, tx, stateDigest, buildDigest, commitDigest };
  return [{ schema: "mayotray.slice/1", anchor: { state, commit: { header, commitDigest } }, tail: [], end: pin },
    { start: pin, end: pin }];
}

function setup(run, save) {
  const session = createSession({ brain: createBrain({ wasm: loadBrainWasm() }), storage: new MemoryStorage(),
    actor: "cli", authorize: () => true, sampleContext: () => ({ clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" }) });

  async function history(name, host) {
    const head = await host.head();
    const pins = { start: await host.pin("0"), end: await host.pin() };
    const slice = await host.slice("0");
    const pinFile = save(`${name}.pins`, pins);
    const file = save(`${name}.slice`, slice);
    const trusted = ["--pins", pinFile];

    assert.equal(run(["log", file, ...trusted], "").counts.commits, Number(head.tx) + 1);
    const verified = run(["verify", file, ...trusted], "");
    assert.equal(verified.digest, pins.end.stateDigest);
    assert.equal(verified.items.at(-1).grade, "re-execute");
    const exact = { doc: pins.end.doc, grade: "re-execute", assurance: "exact", revision: head };
    assert.deepEqual(run(["replay", file, ...trusted], "").items, [exact]);
    const restored = run(["replay", file, "--restore", ...trusted], "");
    assert.equal(restored.severity, "warning");
    assert.deepEqual(restored.items, [{ ...exact, grade: "restore", assurance: "degraded" }]);

    for (let tx = 0; tx <= Number(head.tx); tx++) {
      const at = ["--at", String(tx), ...trusted];
      const { stateDigest } = await host.pin(String(tx));
      const report = run(["inspect", file, ...at], "");
      assert.equal(report.digest, stateDigest);
      assert.deepEqual(run(["inspect", file, "--kind", name, ...at], ""), report);
      if (tx === 0) continue;
      const { patch } = slice.tail[tx - 1];
      assert.deepEqual(run(["diff", file, `${tx - 1}..${tx}`, ...trusted], "").items, patch);
    }

    const at = ["--at", head.tx, ...trusted];
    assert.match(run(["inspect", file, "--kind", "ledger", ...at], "", 1).summary, /--kind mismatch$/);
    assert.match(run(["inspect", file, "--kind", name], "", 1).summary, /--kind mismatch$/);
    assert.equal(run(["inspect", file, "--kind", "history", ...at], "", 1).summary, "Expected inspect");
    assert.match(run(["audit", file, "--time", "0", ...at], "", 1).summary, /^Use --time/);
    run(["verify", file], "", 1);

    const tampered = structuredClone(slice);
    tampered.tail[0].operation = "{}";
    run(["verify", "-", ...trusted], tampered, 2);
    run(["inspect", "-", ...at], tampered, 2);

    const other = structuredClone(pins);
    other.start.engine = other.end.engine = "mayotray.ledger/1";
    run(["verify", file, "--pins", save(`${name}.other`, other)], "", 2);
    const [unknown, unknownPins] = forge(slice, () => {}, "mayotray.unknown/1");
    assert.equal(run(["verify", "-", "--pins", save(`${name}.unknown`, unknownPins)], unknown, 2).summary, mismatch);

    const rebuilt = structuredClone(slice);
    rebuilt.anchor.commit.header.buildDigest = "a".repeat(64);
    const [build, buildPins] = forge(rebuilt, () => {});
    const missing = ["--pins", save(`${name}.build`, buildPins)];
    for (const verb of ["verify", "replay"]) assert.equal(run([verb, "-", ...missing], build, 2).summary, "BuildMismatch");
    assert.equal(run(["inspect", "-", "--at", "0", ...missing], build, 2).summary, "BuildMismatch");
    assert.equal(run(["replay", "-", "--restore", ...missing], build).items[0].assurance, "degraded");

    const attempts = [forge(slice, state => { state.engine = "mayotray.ledger/1"; })];
    if (name !== "timetravel") {
      attempts.push(forge(slice, state => { delete state.engine; }), forge(slice, () => {}, "mayotray.timetravel/1"));
    }
    for (const [i, [forged, pins]] of attempts.entries()) {
      const flags = ["--pins", save(`${name}.forged-${i}`, pins)];
      for (const args of [["verify", "-"], ["replay", "-", "--restore"], ["inspect", "-", "--at", "0"], ["diff", "-", "0..0"]]) {
        assert.equal(run([...args, ...flags], forged, 2).summary, mismatch);
      }
    }
    return { file, at, pins, slice, state: (await host.snapshot()).state, digest: pins.end.stateDigest };
  }

  function preview({ file, at, digest }, kit, state, edit) {
    const next = kit.apply({ state: structuredClone(state), baseTx: state.tx ?? state.step, edits: [edit] });
    const report = run(["preview", file, ...at, "--set", canonical(edit)], "");
    assert.equal(report.digest, digest);
    assert.deepEqual(report.diff, next.diff);
    assert.equal(report.audit.digest, hash(next.state));
    return report;
  }
  return { session, history, preview };
}

export async function palette(run, save) {
  const { session, history, preview } = setup(run, save);
  const palette = session.open("colors", createDurablePalette, { wasm: compileBuild(loadPaletteWasm()) });
  await palette.create({ requestId: "new" });
  const swatch = { id: "needs review", version: "1", value: "#ff0" };
  await palette.apply({ requestId: "swatch", baseTx: "0", edits: [{ op: "swatch", swatch }] });
  const lens = { id: "late", label: "Late", channel: "badge", priority: 1, swatchId: swatch.id,
    selection: { doc: "book", id: "overdue" } };
  await palette.apply({ requestId: "lens", baseTx: "1", edits: [{ op: "lens", lens }] });
  await palette.revertTo({ requestId: "undo", baseTx: "2", at: "1" });
  await palette.apply({ requestId: "again", baseTx: "3", edits: [{ op: "lens", lens }] });
  const colors = await history("palette", palette);
  const active = "swatch/needs%20review", version = "version/needs%20review/1";
  const keys = report => report.items.map(item => item.key);
  const snapshot = run(["inspect", "-"], colors.state);
  assert.deepEqual(snapshot, run(["inspect", "-", "--kind", "palette"], colors.state));
  assert.deepEqual(keys(snapshot), ["background", "lens/late", active, version]);
  assert.deepEqual(snapshot.counts, { swatches: 1, versions: 1, lenses: 1, total: 4 });
  assert.equal(run(["audit", colors.file, ...colors.at], "").counts.total, 0);
  assert.deepEqual(keys(run(["trace", colors.file, ...colors.at, "--target", "lens/late"], "")), ["lens/late", active, version]);
  assert.deepEqual(keys(run(["impact", colors.file, ...colors.at, "--target", version], "")), [active, "lens/late"]);
  run(["trace", "-", "--target", "lens/absent"], colors.state, 2);
  run(["audit", "-"], { ...colors.state, records: {} }, 2);
  preview(colors, palette.kit, colors.state, { op: "background", value: "#000" });
  run(["preview", save("palette.json", colors.state), "--set", canonical({ op: "remove", kind: "swatch", id: swatch.id })], "", 2);
}

export async function timetravel(run, save) {
  const { session, history, preview } = setup(run, save);
  const clock = session.open("clock", createDurableTimeTravel, { wasm: compileBuild(loadTimetravelWasm()) });
  await clock.create({ requestId: "new", origin: {
    clockId: "close", runId: "baseline", positionMs: "1704067200000", timeZone: "UTC", tzVersion: "2026e",
  } });
  for (const [step, command] of [
    { op: "play", rate: { numerator: "1", denominator: "3" } }, { op: "pause", elapsedMs: "100" },
    { op: "seek", positionMs: "1704067200000" }, { op: "advanceCalendar", days: 1 },
  ].entries()) {
    await clock.send({ requestId: `step-${step}`, expectedStep: String(step), command,
      ...(command.op === "advanceCalendar" && { calendarSample: { tzVersion: "2026e", positionMs: "1704153600000" } }) });
  }
  const time = await history("timetravel", clock);
  assert.ok(!("engine" in time.state));
  assert.deepEqual(run(["inspect", time.file, ...time.at], "").items, [time.state]);
  run(["audit", time.file, ...time.at], "");
  assert.deepEqual(run(["trace", time.file, ...time.at, "--target", "close"], "").items, [{ kind: "clock", ...time.state }]);
  run(["trace", time.file, ...time.at, "--target", "absent"], "", 2);
  assert.match(run(["impact", time.file, ...time.at, "--target", "close"], "", 1).summary, /use preview$/);
  preview(time, clock.kit, time.state, { command: { op: "nextEvent" }, events: [{ id: "due", atMs: "1704153600005", priority: 0 }] });
  run(["preview", time.file, ...time.at, "--set", '{"command":{"op":"tick","elapsedMs":"1"}}'], "", 2);
  run(["inspect", "-"], time.state, 1);
  assert.equal(run(["inspect", "-", "--kind", "timetravel"], time.state, 2).summary, "InvalidRequest");

  await clock.fork({ requestId: "fork", target: "what-if", at: "3" });
  const branch = session.open("what-if", createDurableTimeTravel, { wasm: compileBuild(loadTimetravelWasm()) });
  const { slice: main, pins: mainPins } = time;
  const source = await clock.pin("3"), fork = await branch.pin();
  const catalog = { branches: [{ name: "main", head: mainPins.end }, { name: "what-if", head: fork, fork: source }] };
  const bundle = { slices: [main, await branch.slice("0")], catalog };
  const branches = ["--pins", save("branches.pins", { bounds: [mainPins, { start: fork, end: fork }], catalogDigest: hash(catalog) })];
  assert.equal(run(["log", "-", ...branches], bundle).items.at(-1).kind, "fork");
  const trace = run(["trace", "-", "--at", "branch:what-if", "--target", "what-if", ...branches], bundle);
  assert.deepEqual(trace.items[1], { kind: "parent", clockId: "close", runId: "baseline", segmentId: "1", step: "3" });
  const moved = run(["diff", "-", "branch:main..branch:what-if", ...branches], bundle);
  assert.equal(JSON.parse(moved.items[0].after).runId, "what-if");
}

export async function link(run, save) {
  const { session, history, preview } = setup(run, save);
  const link = session.open("relationships", createDurableLink, { wasm: compileBuild(loadLinkWasm()) });
  const edge = (id, from, to) => ({ id, enabled: true, mode: "push", transform: "",
    source: { doc: from, element: { named: { namespace: "cells", key: "total" } } },
    target: { doc: to, element: { named: { namespace: "cells", key: "total" } } } });
  const sourceRev = { digest: "b".repeat(64), engine: "mayotray.ledger/1", tx: "1" };
  const outcome = { kind: "deadLetter", reason: "missing account" };
  await link.create({ requestId: "new" });
  await link.apply({ requestId: "links", baseTx: "0", edits: [{ op: "add",
    links: [edge("book", "ledger", "book"), edge("deck", "book", "deck"), edge("memo", "crm", "memo")] }] });
  await link.apply({ requestId: "refusal", baseTx: "1",
    edits: [{ op: "recordDeliveries", deliveries: [{ linkId: "book", sourceRev, outcome }] }] });
  await link.apply({ requestId: "retry", baseTx: "2",
    edits: [{ op: "recordDeliveries", deliveries: [{ linkId: "memo", sourceRev, outcome: { ...outcome, kind: "deferred" } }] }] });
  const links = await history("link", link);
  const ids = report => report.items.map(item => item.id);
  const registry = run(["inspect", "-"], links.state);
  assert.deepEqual(registry, run(["inspect", "-", "--kind", "link"], links.state));
  assert.deepEqual(ids(registry), ["book", "deck", "memo"]);
  assert.deepEqual(registry.counts, { links: 3, enabled: 3, retries: 1, deadLetters: 1, total: 3 });
  const audit = run(["audit", links.file, ...links.at], "", 2);
  assert.deepEqual(audit.items.map(item => [item.linkId, item.retry.deadLetter]), [["book", true], ["memo", false]]);
  const target = (verb, id, status) => run([verb, links.file, ...links.at, "--target", id], "", status);
  assert.deepEqual(ids(target("trace", "doc/deck")), ["deck", "book"]);
  assert.deepEqual(ids(target("trace", "link/deck")), ["deck", "book"]);
  assert.deepEqual(ids(target("impact", "doc/ledger")), ["book", "deck"]);
  assert.deepEqual(ids(target("impact", "link/book")), ["deck"]);
  target("trace", "doc/absent", 2);
  target("trace", "deck", 1);
  const disabled = { op: "setEnabled", linkId: "book", enabled: false };
  const fixed = preview(links, link.kit, links.state, disabled);
  assert.equal(fixed.audit.severity, "warning");

  const [bare, barePins] = forge(links.slice, state => { delete state.engine; }, "mayotray.timetravel/1");
  run(["verify", "-", "--pins", save("bare.pins", barePins)], bare, 2);
  run(["replay", "-", "--restore", "--pins", save("bare.pins", barePins)], bare, 2);
}
