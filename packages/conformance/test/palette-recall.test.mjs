import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createPalette, groupByCustomer, investigate, reviewLens, project, combine, reviewPeriods, scaleLens } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createWorkbook } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";

const fixture = JSON.parse(readFileSync(new URL("../../../docs/mayotray.palette.example.json", import.meta.url)));
const { context, actions, expected, targets } = fixture;
const ms = date => String(Date.parse(date));
const periods = reviewPeriods(ms(context.now), context.zone);
const plan = { actor: context.actor, color: { family: "yellow" }, ...periods.previousWeek };
const palette = createPalette({ wasm: loadPaletteWasm() });
const swatch = (id, value, version = "1") => ({ id, version, value });
const yellow = palette.mark(swatch("review", "#ff0"));
const green = palette.mark(swatch("done", "#00ff00"));
const locate = ({ id }) => ({ open: targets[id].current });
const sheet = compileBuild(loadSheetWasm("tier0_calc"));

it("resolves local week and renewal boundaries across a year and daylight saving", () => {
  expect(periods.previousWeek).toEqual({ startMs: ms(expected.startInclusive), endMs: ms(expected.endExclusive) });
  expect(periods.nextMonth).toEqual({ startMs: ms("2027-01-01T05:00Z"), endMs: ms("2027-02-01T05:00Z") });
  const spring = reviewPeriods(ms("2026-03-10"), context.zone).previousWeek;
  expect(Number(spring.endMs) - Number(spring.startMs)).toBe(167 * 3600000);
  const fall = reviewPeriods(ms("2026-11-03"), context.zone).previousWeek;
  expect(Number(fall.endMs) - Number(fall.startMs)).toBe(169 * 3600000);
});

async function workbooks() {
  const storage = new MemoryStorage();
  const allowed = new Set(context.authorizedSources);
  const clocks = new Map();
  const open = (doc, actor) => createWorkbook({ doc, actor, wasm: sheet, storage, authorize: () => allowed.has(doc),
    sampleRecordedAtMs: () => clocks.get(doc),
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }) });
  for (const doc of allowed) {
    clocks.set(doc, ms(context.historyStarts[doc]));
    await open(doc, "setup").create({ requestId: "create" });
  }
  for (const [id, date, actor, origin, operation, channel, family, members] of actions) {
    const doc = targets[members[0]].source;
    clocks.set(doc, ms(date));
    const book = open(doc, actor);
    const txMeta = palette.record({ eventId: id, gestureId: id, origin, operation, channel, occurredAtMs: ms(date),
      targets: members.map(key => ({ id: key, original: targets[key].original })),
      after: family === null ? null : family === "yellow" ? yellow : green });
    // This application keeps mark state in a companion column. The action commits with the state.
    const edits = members.map(key => ({ op: "set", sheetId: 1, col: channel === "highlight" ? 5 : 6,
      row: Number(targets[key].original.match(/\d+$/)[0]), input: family ?? "" }));
    const command = { requestId: id, baseTx: (await book.head()).tx, txMeta, edits };
    const receipt = await book.apply(command);
    expect(await book.apply(command)).toBe(receipt);
  }
  const books = context.authorizedSources.map(doc => open(doc, context.actor));
  const journals = async () => (await Promise.all(books.map(book => palette.readJournal(book,
    { startMs: "0", endMs: ms(context.synchronizedThrough) })))).filter(Boolean);
  return { allowed, books, journals };
}

it("recalls the original gestures across three Brain journals and leaves all workbook heads untouched", async () => {
  const { allowed, books, journals } = await workbooks();
  const heads = () => Promise.all(books.map(book => book.head()));
  const initial = await heads();
  const sources = await journals();
  const result = palette.query(plan, sources, locate);
  expect(result.results.map(({ id, evidence, state, open }) => ({
    target: id, evidence: evidence.map(e => e.eventId), state, open,
  }))).toEqual(expected.results);
  expect(result).toMatchObject({ gestureCount: 4, distinctTargetCount: 4, targetMatchCount: 5, coverage: "partial",
    gaps: [{ source: "renewals", startMs: plan.startMs, endMs: ms(context.historyStarts.renewals) }] });
  const lens = reviewLens(result.results);
  expect(lens.overlay.map(r => r.id)).toEqual(expected.reviewLens.outline);
  expect(lens.historyOnly.map(r => r.id)).toEqual(expected.reviewLens.historyOnly);
  expect(result.results[0].evidence[0].original).toBe("Open!B8");
  sources[0].actions.push(sources[0].actions[1]);
  sources[0].actions.reverse();
  expect(palette.query(plan, sources, locate)).toEqual(result);
  expect(await heads()).toEqual(initial);
  allowed.delete("renewals");
  const restricted = palette.query(plan, await journals(), locate);
  expect(restricted).toMatchObject({ gestureCount: 3, targetMatchCount: 4, distinctTargetCount: 3, gaps: [] });
  expect(JSON.stringify(restricted)).not.toContain("renewals");
});

it("does not turn repeated highlights into new gestures after compaction discards the baseline", async () => {
  let now = "0";
  const book = createWorkbook({ doc: "marks", actor: context.actor, wasm: sheet, requireBuild: true,
    sampleRecordedAtMs: () => now, authorize: () => true });
  await book.create({ requestId: "create" });
  async function write(tx, after) {
    now = String(tx);
    const txMeta = after === undefined ? {} : palette.record({
      eventId: now, gestureId: now, occurredAtMs: now, origin: "manual", operation: after ? "apply" : "clear",
      channel: "highlight", targets: [{ id: "i17", original: "A1" }], after,
    });
    await book.apply({ requestId: now, baseTx: String(tx - 1), txMeta,
      edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: now }] });
  }
  await write(1, yellow);
  await write(2);
  await write(3, yellow);
  const recall = async startMs => palette.query({ ...plan, startMs, endMs: String(Number(startMs) + 1) },
    [await palette.readJournal(book, { startMs: "0", endMs: "6" })], locate);
  expect(await recall("3")).toMatchObject({ coverage: "complete", results: [], uncertain: [] });
  const archive = new Map();
  await book.sealAndCompactThrough("2", {
    async put(key, slice) { archive.set(key, slice); }, async get(key) { return archive.get(key) ?? null; },
  });
  expect(await recall("3")).toMatchObject({ coverage: "partial", results: [], gestureCount: 0,
    uncertain: [{ source: "marks", id: "i17", eventId: "3" }] });
  await write(4, null);
  await write(5, yellow);
  expect(await recall("5")).toMatchObject({ coverage: "complete", gestureCount: 1, uncertain: [] });
});

async function markHistory(wasm = sheet) {
  let now = "0";
  const storage = new MemoryStorage();
  const open = (doc, store = storage) => createWorkbook({ doc, actor: plan.actor, wasm, storage: store,
    requireBuild: wasm === sheet, sampleRecordedAtMs: () => now, authorize: () => true });
  const book = open("marks");
  await book.create({ requestId: "create" });
  async function write(target, time, after, ids = ["i17"]) {
    now = String(time);
    const txMeta = after === undefined ? {} : palette.record({
      eventId: now, gestureId: now, occurredAtMs: now, origin: "manual", operation: after ? "apply" : "clear",
      channel: "highlight", targets: ids.map(id => ({ id, original: targets[id].original })), after,
    });
    await target.apply({ requestId: now, baseTx: (await target.head()).tx, txMeta,
      edits: ids.map(id => ({ op: "set", sheetId: 1, row: Number(targets[id].original.match(/\d+$/)[0]),
        col: after === undefined ? 6 : 5, input: after === undefined ? "other" : after?.family ?? "" })) });
  }
  return { book, storage, open, write };
}

async function recallAt(book, time, access = locate, pin) {
  const journal = await palette.readJournal(book, { startMs: "0", endMs: "10" }, pin);
  return palette.query({ ...plan, startMs: String(time), endMs: String(time + 1) }, [journal], access);
}

it("keeps evidence but not stale current marks across a revert and resumes after a known write", async () => {
  const { book, write } = await markHistory();
  await write(book, 1, yellow);
  const before = await book.pin();
  await book.revertTo({ requestId: "revert", baseTx: "1", tx: "0" });
  expect(await recallAt(book, 1, locate, before)).toMatchObject({ coverage: "complete", results: [{ state: "yellow", current: yellow }] });
  expect(await recallAt(book, 1)).toMatchObject({
    coverage: "partial", gaps: [], uncertain: [], results: [{ state: "unknown", current: null, evidence: [{ eventId: "1" }] }],
  });
  expect(await recallAt(book, 1, () => ({ open: "A1", current: null })))
    .toMatchObject({ coverage: "complete", results: [{ state: "cleared", current: null }] });
  expect(await recallAt(book, 1, () => ({ open: "A1", current: green })))
    .toMatchObject({ coverage: "complete", results: [{ state: "green", current: green }] });
  expect(await recallAt(book, 1, () => ({ open: null })))
    .toMatchObject({ coverage: "complete", results: [{ state: "deleted", current: null }] });
  await write(book, 3, yellow);
  expect(await recallAt(book, 3)).toMatchObject({ coverage: "partial", gaps: [], results: [], gestureCount: 0,
    uncertain: [{ source: "marks", id: "i17", eventId: "3" }] });
  expect(await recallAt(book, 3, () => undefined)).toMatchObject({ coverage: "complete", results: [], uncertain: [] });
  await write(book, 4, yellow);
  expect(await recallAt(book, 4)).toMatchObject({ coverage: "complete", results: [], uncertain: [] });
  await write(book, 5, null);
  await write(book, 6, yellow);
  expect(await recallAt(book, 6)).toMatchObject({ coverage: "complete", gestureCount: 1, uncertain: [] });
});

it("limits a revert to targets written after its retained destination when that destination is available", async () => {
  const { book, write } = await markHistory();
  await write(book, 1, yellow);
  await write(book, 2, yellow, ["i18"]);
  await book.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect(await recallAt(book, 1)).toMatchObject({ results: [{ state: "yellow", current: yellow }] });
  await write(book, 4, yellow, ["i17", "i18"]);
  expect(await recallAt(book, 4)).toMatchObject({ coverage: "partial", results: [],
    uncertain: [{ id: "i18", eventId: "4" }] });
  expect(await recallAt(book, 4, ref => ref.id === "i17" ? locate(ref) : undefined))
    .toMatchObject({ coverage: "complete", results: [], uncertain: [] });
  const withoutSlices = { historyBounds: book.historyBounds, revisionAt: book.revisionAt };
  expect(await recallAt(withoutSlices, 4)).toMatchObject({ coverage: "partial", results: [],
    uncertain: [{ id: "i17", eventId: "4" }, { id: "i18", eventId: "4" }] });
});

it("keeps recall available but conservative when an unmeasured workbook cannot supply a revert slice", async () => {
  const { book, write } = await markHistory(new WebAssembly.Module(loadSheetWasm("tier0_calc")));
  await write(book, 1, yellow);
  await book.revertTo({ requestId: "revert", baseTx: "1", tx: "0" });
  await write(book, 3, yellow);
  expect(await recallAt(book, 3)).toMatchObject({ coverage: "partial", results: [],
    uncertain: [{ id: "i17", eventId: "3" }] });
});

it("respects the compaction floor when a revert destination or the previous mark is pruned", async () => {
  const { book, write } = await markHistory();
  await write(book, 1, yellow);
  await write(book, 2, null);
  await book.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  await write(book, 4, yellow);
  const archive = new Map();
  for (const floor of ["2", "3"]) {
    await book.sealAndCompactThrough(floor, {
      async put(key, slice) { archive.set(key, slice); }, async get(key) { return archive.get(key) ?? null; },
    });
    expect(await recallAt(book, 4)).toMatchObject({ coverage: "partial", gaps: [], results: [],
      uncertain: [{ id: "i17", eventId: "4" }] });
  }
});

it("does not count a repeated highlight inherited by a fork as a new decision", async () => {
  const { book, open, write } = await markHistory();
  await write(book, 1, yellow);
  await book.fork({ requestId: "fork", at: "1", target: "copy" });
  const copy = open("copy");
  await write(copy, 3, yellow);
  await write(book, 3, yellow);
  expect(await recallAt(copy, 3)).toMatchObject({ coverage: "partial", gaps: [], results: [],
    uncertain: [{ source: "copy", id: "i17", eventId: "3" }] });
  expect(await recallAt(book, 3)).toMatchObject({ coverage: "complete", results: [], uncertain: [] });
  await write(copy, 4, green);
  await write(copy, 5, yellow);
  expect(await recallAt(copy, 5)).toMatchObject({ coverage: "complete", gestureCount: 1, uncertain: [] });
});

it("does not infer an empty mark from a dated unrelated edit after an undated highlight", async () => {
  const { book, open, write, storage } = await markHistory();
  await write(book, 1, yellow);
  const data = JSON.parse(new TextDecoder().decode(storage.exportBytes()));
  let parent = null;
  for (const { commit } of data.documents[0].entries) {
    delete commit.header.recordedAtMs;
    commit.header.parentCommitDigest = parent;
    commit.commitDigest = createHash("sha256").update(canonical(commit.header)).digest("hex");
    parent = commit.commitDigest;
  }
  const legacy = open("marks", MemoryStorage.importBytes(new TextEncoder().encode(canonical(data))));
  await write(legacy, 2, undefined, ["i18"]);
  await write(legacy, 3, yellow);
  expect(await recallAt(legacy, 3)).toMatchObject({ coverage: "partial", gaps: [], results: [],
    uncertain: [{ source: "marks", id: "i17", eventId: "3" }] });
  await write(legacy, 4, yellow);
  expect(await recallAt(legacy, 4)).toMatchObject({ coverage: "complete", results: [], uncertain: [] });
});

it("refuses missing time or metadata inside an already dated journal", async () => {
  const { book, write } = await markHistory();
  await write(book, 1, yellow);
  for (const missing of [{ recordedAtMs: null }, { txMeta: null }]) {
    const source = { ...book, async revisionAt(tx) {
      const revision = await book.revisionAt(tx);
      return tx === "1" ? { ...revision, ...missing } : revision;
    } };
    await expect(palette.readJournal(source, plan)).rejects.toThrow("TimeUnavailable");
  }
});

it("returns only evidence known and effective at the investigation cutoff, never a later live state", () => {
  const customer = "North";
  const action = (tx, after, recordedAtMs = tx) => ({ tx, eventId: tx, gestureId: tx, occurredAtMs: tx, recordedAtMs,
    actor: plan.actor, channel: "highlight", origin: "manual", operation: after ? "apply" : "clear",
    targets: [{ id: "i17", original: "A1" }], after });
  const { results } = palette.query({ ...plan, startMs: "0", endMs: "4" }, [
    { source: "sales", startMs: "0", endMs: "4", throughTx: "3",
      actions: [action("1", yellow), action("2", null), action("3", yellow)] },
  ], locate);
  const [highlight] = results;
  expect(highlight.state).toBe("yellow");
  const delayed = { ...highlight, id: "late", evidence: [{ ...highlight.evidence[0], recordedAtMs: "3" }] };
  const groups = [{ customer, evidence: [{ highlight, linkIds: ["owner"] }, { highlight: delayed, linkIds: ["late"] }] }];
  const input = { asOfMs: "2", invoices: [{ id: "due", customer, currency: "USD", openMinor: "1" }], calls: [],
    renewalPeriod: { startMs: "3", endMs: "5" }, renewals: [{ customer, atMs: "3" }],
    callCoverage: new Map([[customer, { startMs: "0", endMs: "4" }]]) };
  const expected = [{ linkIds: ["owner"], highlight: { source: "sales", id: "i17", evidence: [highlight.evidence[0]] } }];
  expect(investigate(groups, input).matches[0].evidence).toEqual(expected);
  expect(investigate(groups, { ...input, calls: [{ customer, atMs: "2" }] }).called[0].evidence).toEqual(expected);
  expect(investigate(groups, { ...input, callCoverage: new Map() }).incomplete[0].evidence).toEqual(expected);
  expect(highlight.evidence).toHaveLength(2);
});

it("groups a real Link registry by customer and reports each open invoice once in its own currency", async () => {
  const { journals } = await workbooks();
  const { results } = palette.query(plan, await journals(), locate);
  const link = createLink({ wasm: loadLinkWasm() });
  const endpoint = (doc, namespace, key) => ({ doc, element: { named: { namespace, key } } });
  const registry = link.add(link.init(), results.filter(r => targets[r.id].customer).map(({ id, source }) => ({
    id, mode: "push", enabled: true, transform: "", source: endpoint(source, "target", id),
    target: endpoint("accounts", "customer", targets[id].customer),
  })));
  const { groups, unresolved } = groupByCustomer(results, doc => link.linksFrom(registry, doc), "accounts");
  expect(unresolved.map(r => r.id)).toEqual(["r9"]);
  expect(groups).toHaveLength(1);
  expect(groups[0].evidence.map(e => e.highlight.id)).toEqual(["i17", "i18", "c7"]);
  const invoice = { customer: "North", id: "inv-1", currency: "USD", openMinor: "12500" };
  const renewal = { customer: "North", atMs: ms("2027-01-10") };
  const calls = [{ customer: "North", atMs: ms("2026-12-22") }];
  const input = { asOfMs: ms(context.now), invoices: [invoice, invoice, { ...invoice, id: "inv-2", openMinor: "3750" },
    { ...invoice, id: "inv-3", currency: "EUR", openMinor: "500" }],
    calls, renewals: [renewal, renewal, { ...renewal, atMs: periods.nextMonth.endMs }],
    renewalPeriod: periods.nextMonth,
    callCoverage: new Map([["North", { startMs: plan.startMs, endMs: ms("2027-01-01") }]]) };
  const { matches } = investigate(groups, input);
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ customer: "North", cutoffMs: ms("2026-12-23T14:00Z"),
    balances: [{ currency: "USD", openMinor: "16250" }, { currency: "EUR", openMinor: "500" }],
    renewalDates: [renewal.atMs] });
  expect(investigate(groups, { ...input, callCoverage: new Map() })).toMatchObject({ matches: [], incomplete: [{ customer: "North" }] });
  expect(investigate(groups, { ...input, renewals: [] }).matches).toEqual([]);
  expect(() => investigate(groups, { ...input, invoices: [invoice, { ...invoice, openMinor: "1" }] })).toThrow("InvoiceConflict");
  calls.push({ customer: "North", atMs: ms("2026-12-24") });
  expect(investigate(groups, input)).toMatchObject({ matches: [], called: [{ customer: "North" }] });
});

it("reopens a review at its named cut without mixing in later actions or a wrong source", async () => {
  const history = createHistory({ wasm: loadHistoryWasm() });
  const { books, journals } = await workbooks();
  const cutoff = ms("2026-12-23T17:00Z");
  await history.tag("finance", "Wednesday", books, { recordedAtMs: cutoff });
  const pins = (await history.inspect("finance", "Wednesday", books)).map(item => item.pin);
  const coverage = { startMs: plan.startMs, endMs: cutoff };
  const earlier = [];
  for (const book of books) {
    const { doc } = await book.historyBounds();
    earlier.push(await palette.readJournal(book, coverage, pins.find(pin => pin.doc === doc)));
  }
  const then = palette.query({ ...plan, endMs: cutoff }, earlier, ref => ({ open: targets[ref.id].original }));
  const today = palette.query(plan, await journals(), locate);
  expect(then.results.find(r => r.id === "i18")).toMatchObject({ state: "yellow", open: "Open!B9" });
  expect(today.results.find(r => r.id === "i18")).toMatchObject({ state: "cleared", open: "Open!B24" });
  expect(then.results.map(r => r.id)).not.toContain("r9");
  await expect(palette.readJournal(books[0], coverage, pins.find(pin => pin.doc === "calls"))).rejects.toThrow("PinMismatch");
});

it("distinguishes pinned colors, uncertainty, protected channels, and conflicting overlays", () => {
  const theme = { roles: { attention: "review" }, active: { review: "2" },
    swatches: [swatch("review", "#ff0"), swatch("review", "#0f0", "2")] };
  const input = { subject: "North", scopes: [], assignments: [], fallback: { role: "attention" } };
  expect(palette.resolve(theme, input)).toMatchObject({ mark: { family: "green" }, cue: "unknown-background" });
  expect(palette.resolve(theme, { ...input, local: { swatch: "review", version: "1" }, background: "#fff" }))
    .toMatchObject({ mark: yellow, cue: "low-contrast" });
  expect(palette.inspect({ value: "#fff8", background: "#000" })).toMatchObject({ family: "unknown", contrastMilli: null });
  expect(palette.inspect({ value: "oklch(1 0 0)", background: "#000" }).contrastMilli).toBe(21000);
  expect(() => palette.inspect({ value: "yellow", background: "#fff" })).toThrow();
  const direct = [{ source: "a", id: "1" }], related = [{ source: "b", id: "1" }];
  const both = combine(direct, related, "union");
  expect(combine(both, related, "difference")).toEqual(direct);
  expect(combine(both, related, "intersection")).toEqual(related);
  const lens = { id: "risk", color: "#f00", label: "Risk", priority: 1, channel: "outline", targets: both };
  const other = { ...lens, id: "review", label: "Flagged" };
  expect(() => project([lens, other], direct)).toThrow("LensConflict");
  const projection = project([lens, { ...other, priority: 0 }], direct);
  expect(projection.overlay).toHaveLength(1);
  expect(projection.suppressed).toEqual([{ ref: direct[0], lensId: "review", winner: "risk" }]);
  const scale = { unit: "USD cents", bands: [
    { from: 0, label: "Low", color: "#fff" }, { from: 10000, label: "High", color: "#f00" },
  ], missing: { label: "Unknown", color: "#ddd" } };
  const exposure = scaleLens("exposure", scale, [{ ...direct[0], value: 10000 }, { ...related[0], value: null }]);
  expect(project([lens, ...exposure], both).legend).toEqual(["Risk", "High (USD cents)", "Unknown (USD cents)"]);
  expect(() => scaleLens("exposure", scale, [{ ...direct[0], value: -1 }])).toThrow("BelowScale");
});

it("excludes no-ops, undo, redo and inaccessible targets, and reports uncertainty and unsupported history", async () => {
  const journal = (await (await workbooks()).journals())[0];
  const apply = journal.actions.find(a => a.eventId === "a1");
  const action = (tx, props) => ({ ...apply, tx, eventId: "e" + tx, gestureId: "g" + tx, ...props });
  const source = { ...journal, throughTx: "7", actions: [
    apply, action("3", {}), action("4", { operation: "undo", causedBy: "a1", after: null }),
    action("5", { operation: "redo", causedBy: "a1" }),
    action("6", { after: palette.mark(swatch("unsure", "#eee")) }),
    action("7", { after: yellow, origin: "agent" }),
  ] };
  const result = palette.query(plan, [source], ref => ref.id === "i17" ? locate(ref) : undefined);
  expect(result).toMatchObject({ gestureCount: 1, targetMatchCount: 1, uncertain: [{ id: "i17", eventId: "e6" }] });
  expect(JSON.stringify(result)).not.toContain("i18");
  const unsupported = await palette.readJournal({
    async historyBounds() { return { doc: "old", floor: "0", head: { tx: "0" } }; },
    async revisionAt() { return { txMeta: null, recordedAtMs: null, revision: { tx: "0" } }; },
  }, plan);
  expect(palette.query(plan, [unsupported], locate)).toMatchObject({ coverage: "partial", results: [] });
});
