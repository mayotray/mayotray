import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { calendarEvent, createDurableCalendar, localDateTime } from "@mayotray/calendar";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { canonical, compileBuild, cutProofDigest, MemoryStorage, OutcomeDag, UseLog } from "@mayotray/host";
import { createDurableLedger, ledgerWasmUrl } from "@mayotray/ledger";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";

const hash = value => createHash("sha256").update(canonical(value)).digest("hex");
const load = url => compileBuild(readFileSync(url));
const sampleContext = () => ({ clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" });
const set = input => ({ op: "set", sheetId: 1, row: 1, col: 1, input });
const bounds = async (host, tx = "0") => ({ start: await host.pin(tx), end: await host.pin() });

export async function history(run, save) {
  const module = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm")));
  const storage = new MemoryStorage();
  const workbook = doc => createWorkbook({ doc, module, storage, requireBuild: true, sampleContext });
  const sheet = workbook("book");
  await sheet.create({ requestId: "new" });
  await sheet.apply({ requestId: "a", baseTx: "0", edits: [set("5")] });
  await sheet.apply({ requestId: "b", baseTx: "1", edits: [set("6")] });
  const middle = await sheet.pin("1");
  const pins = await bounds(sheet);
  const slice = await sheet.slice("0");
  const pinFile = save("bounds.json", pins);
  const file = save("slice.json", slice);
  const replay = ["replay", file, "--pins", pinFile];
  const exact = run(replay, "");
  assert.deepEqual(exact.items, [{ grade: "re-execute", assurance: "exact", revision: await sheet.head(), doc: "book" }]);
  const restored = run([...replay, "--restore"], "");
  assert.equal(restored.severity, "warning");
  assert.deepEqual(restored.items, [{ ...exact.items[0], grade: "restore", assurance: "degraded" }]);
  assert.equal(readFileSync(file, "utf8"), canonical(slice));
  run(["replay", "-"], slice, 1);
  const tampered = structuredClone(slice);
  tampered.tail[0].operation = "{}";
  run(["replay", "-", "--pins", pinFile], tampered, 2);
  run(["replay", "-", "--pins", pinFile, "--restore"], tampered, 2);
  const unavailable = await sheet.slice("0", "0");
  unavailable.anchor.commit.header.buildDigest = unavailable.end.buildDigest = "a".repeat(64);
  unavailable.anchor.commit.commitDigest = unavailable.end.commitDigest = hash(unavailable.anchor.commit.header);
  const missing = ["replay", "-", "--pins", save("unavailable.json", { start: unavailable.end, end: unavailable.end })];
  run(missing, unavailable, 2);
  assert.equal(run([...missing, "--restore"], unavailable).items[0].assurance, "degraded");

  for (const at of ["1", "rev:1", middle.commitDigest]) {
    assert.equal(run(["inspect", file, "--at", at, "--pins", pinFile], "").digest, middle.stateDigest);
  }
  const retained = await sheet.slice("1");
  const retainedArgs = ["inspect", "-", "--pins", save("retained.json", await bounds(sheet, "1")), "--at"];
  assert.equal(run([...retainedArgs, "0"], retained, 2).summary, "BelowFloor");
  assert.equal(run([...retainedArgs, "3"], retained, 2).summary, "Revision unavailable");
  run(["inspect", file, "--at", "1", "--pins", save("wrong.json", { start: pins.start, end: middle })], "", 2);
  const headers = { commits: [slice.anchor.commit, ...slice.tail.map(entry => entry.commit)] };
  assert.equal(run(["log", "-", "--pins", pinFile, "--limit", "1"], headers).omitted, 2);
  run(["inspect", "-", "--at", "1", "--pins", pinFile], headers, 2);
  const change = run(["diff", file, "rev:1..2", "--pins", pinFile], "");
  const row = change.items.find(item => item.relation === "cell");
  assert.equal(JSON.parse(row.before).input, "5");
  assert.equal(JSON.parse(row.after).input, "6");
  assert.equal(run(["diff", file, "1..1", "--pins", pinFile], "").counts.total, 0);

  const calendar = createDurableCalendar({ wasm: loadCalendarWasm(), store: {
    brain: sheet.brain, doc: "calendar", storage, actor: "ops", requireBuild: true, sampleContext, authorize: () => true,
  } });
  await calendar.create({ requestId: "new" });
  const unicode = ["\uE000", "😀"];
  await calendar.apply({ requestId: "events", baseTx: "0", edits: [
    { op: "createCalendar", calendar: { id: "team", name: "Team" } },
    ...unicode.toReversed().map(id => ({ op: "upsertEvent", event: calendarEvent({
      id, calendarId: "team", start: localDateTime({ year: 2026, month: 3, day: 6 }), durationMs: "60000",
    }) })),
  ] });
  const unicodeSlice = await calendar.slice("0");
  const unicodePins = save("calendar-pins.json", await bounds(calendar));
  const unicodeDiff = run(["diff", "-", "0..1", "--pins", unicodePins], unicodeSlice);
  assert.deepEqual(unicodeDiff.items, unicodeSlice.tail[0].patch);
  assert.deepEqual(unicodeDiff.items.filter(item => item.relation === "event").map(item => JSON.parse(item.after).id), unicode);

  await sheet.fork({ requestId: "fork", target: "budget", at: "1" });
  const branch = workbook("budget");
  await branch.apply({ requestId: "write", baseTx: "0", edits: [set("9")] });
  const ledger = createDurableLedger({ wasm: load(ledgerWasmUrl), store: { doc: "ledger", actor: "ops",
    brain: sheet.brain, storage, requireBuild: true, sampleContext, authorize: () => true } });
  await ledger.create({ requestId: "new" });
  await ledger.apply({ requestId: "write", baseTx: "0",
    edits: [{ op: "createAccount", kind: "asset", id: "cash", currency: "USD" }] });
  const link = createLink(load(linkWasmUrl));
  const source = { doc: "ledger", element: { named: { namespace: "accounts", key: "cash" } } };
  const target = { doc: "book", element: { sheetCell: { sheetId: 1, row: 1, col: 1 } } };
  const state = link.add(link.init(), { id: "cash", mode: "push", source, target, transform: "minor", enabled: true });
  const sourceRev = await ledger.head(), targetRev = await sheet.head();
  const cut = { state: link.recordDelivery({ state, sourceRev, linkId: "cash",
    outcome: { kind: "applied", targetRev, targetTx: targetRev.tx, mappingVersion: "v1" } }),
    members: [pins.end, await ledger.pin()] };
  const cutDigest = await cutProofDigest(cut);
  const slices = [slice, await ledger.slice("0")];
  const pair = { bounds: [pins, await bounds(ledger)], cutDigest };
  const pairFile = save("pair.json", pair);
  const verify = ["verify", "-", "--pins", pairFile];
  const verified = run(verify, { slices, cut });
  assert.deepEqual(verified.items.at(-1), { cutDigest, consistent: true, settled: true, grade: "cut" });
  const legacy = { schema: "mayotray.cli.cut/1", state: cut.state,
    members: cut.members.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })) };
  assert.equal(run(["verify", "-", "--pins", save("legacy.json", { cutDigest: hash(legacy) })],
    { cut: legacy }).items[0].settled, true);
  run(["verify", "-"], { cut: { ...legacy, schema: "mayotray.cli.cut/2" } }, 2);
  run(verify, { slices, cut: { ...cut, state } }, 2);
  const bad = structuredClone(cut);
  bad.members[1].commitDigest = "f".repeat(64);
  run(["verify", "-", "--pins", save("bad-cut.json", { ...pair, cutDigest: hash(bad) })], { slices, cut: bad }, 2);
  const select = ["inspect", "-", "--pins", pairFile, "--at", `cut:${cutDigest}`];
  run(select, { slices, cut }, 1);
  assert.equal(run([...select, "--doc", "book"], { slices, cut }).digest, pins.end.stateDigest);
  assert.equal(run([...select, "--doc", "ledger"], { slices, cut }).digest, cut.members[1].stateDigest);

  const catalog = {
    branches: [{ name: "main", head: pins.end }, { name: "what-if", head: await branch.pin(), fork: middle }],
    cuts: [{ name: "year-end", proof: cut }],
    tags: [{ name: "published", cut: "year-end" }],
  };
  const bundle = { slices: [...slices, await branch.slice("0")], catalog };
  const catalogPins = { bounds: [...pair.bounds, await bounds(branch)], catalogDigest: hash(catalog) };
  const catalogFile = save("catalog.json", catalogPins);
  const log = run(["log", "-", "--pins", catalogFile], bundle);
  assert.deepEqual(log.items.slice(-5).map(item => item.kind), ["branch", "branch", "fork", "cut", "tag"]);
  for (const at of ["cut:year-end", "tag:published"]) {
    assert.equal(run(["inspect", "-", "--pins", catalogFile, "--at", at, "--doc", "book"], bundle).digest,
      pins.end.stateDigest);
  }
  const branches = run(["diff", "-", "branch:main..branch:what-if", "--pins", catalogFile], bundle);
  assert.equal(JSON.parse(branches.items.find(item => item.relation === "cell").after).input, "9");
  assert.equal(run(["diff", "-", "tag:published..cut:year-end", "--doc", "book", "--pins", catalogFile],
    bundle).counts.total, 0);
  const changed = structuredClone(bundle);
  changed.catalog.branches[1].fork = pins.start;
  run(["log", "-", "--pins", catalogFile], changed, 2);
  run(["log", "-", "--pins", save("fork.json", { ...catalogPins, catalogDigest: hash(changed.catalog) })], changed, 2);

  const published = await new UseLog().publish({ inputPins: [pins.end], report: "net" },
    () => ({ output: { value: "6" }, builds: [pins.end.buildDigest], checks: {} }));
  const usePins = { useIds: [published.id], inputPins: [pins.end] };
  const verifyUse = ["verify", "-", "--pins", save("uses.json", usePins)];
  assert.equal(run(verifyUse, { uses: [published] }).items[0].grade, "use");
  run(verifyUse, { uses: [{ ...published, output: "changed" }] }, 2);
  run(verifyUse, { uses: [{ ...published, use: { ...published.use, report: "changed" } }] }, 2);
  run(["verify", "-", "--pins", save("pin.json", { ...usePins, inputPins: [middle] })], { uses: [published] }, 2);
  const trace = ["lineage", "-", "--target"];
  const evidence = { cut, uses: [published] };
  const lineage = run([...trace, published.id], evidence);
  assert.deepEqual(lineage.items.find(item => item.kind === "input").pin, pins.end);
  const binding = lineage.items.find(item => item.kind === "binding");
  assert.deepEqual(binding.source, source);
  assert.deepEqual(binding.target, target);
  assert.deepEqual(binding.cursor.lastApplied.sourceRev, sourceRev);
  assert.ok(run([...trace, "book"], evidence).items.some(item => item.id === published.id));
  const dag = new OutcomeDag();
  const summary = { inputCut: cutDigest, outputCut: hash("release"), promoted: hash("pick"), name: "candidate" };
  const delta = { edit: "6" };
  const winner = await dag.record({ ...summary, score: 2 }, delta);
  const rejected = await dag.record({ ...summary, score: 1 }, { edit: "2" });
  const root = await dag.promote("best", [winner, rejected], winner);
  const outcomes = await Promise.all([root, winner, rejected].map(async id =>
    ({ id, node: await dag.get(id), ...(id === winner && { delta }) })));
  const path = run([...trace, root], { ...evidence, outcomes });
  assert.equal(path.items.find(item => item.kind === "candidate" && item.chosen).child, winner);
  assert.ok(path.items.some(item => item.kind === "binding"));
  assert.ok(path.items.some(item => item.kind === "use" && item.id === published.id));
  delete outcomes[1].delta;
  assert.equal(run([...trace, root], { outcomes }, 2).summary, "DeltaUnavailable");
  run([...trace, root], { outcomes: Array(257).fill(outcomes[0]) }, 2);
}
