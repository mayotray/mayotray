// Two separate invocations. See docs/mayotray.composition.md.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, createKvStorage, createSession } from "@mayotray/host";
import { createSqliteKV } from "@mayotray/kv/sqlite";
import { createLink, createDurableLink, registryAt } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createPalette, createDurablePalette, groupByCustomer, investigate, project, resolveLens, reviewPeriods } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";
import { createDurableSheet } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createDurableTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createTimeTravel, execution } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { openHistory } from "./history-storage.mjs";

const ms = iso => String(Date.parse(iso));
const tuesday = ms("2026-12-29T17:00Z"), thursday = ms("2026-12-31T17:00Z");
const periods = reviewPeriods(thursday, "UTC");
const actor = "alex";
const brain = createBrain({ wasm: loadBrainWasm() });
const sheet = compileBuild(loadSheetWasm("tier0_calc"));
const palette = createPalette({ wasm: loadPaletteWasm() });
const link = createLink({ wasm: loadLinkWasm() });
const time = createTimeTravel({ wasm: loadTimetravelWasm() });
// A second clock, held at one accounting instant as new facts arrive.
const clock = time.create({ clockId: "close", runId: "baseline", positionMs: ms("2024-12-31"),
  timeZone: "UTC", tzVersion: "2026e" });
const sample = execution(clock, "7");
const set = (row, col, input) => ({ op: "set", sheetId: 1, row, col, input });
const grid = rows => rows.flatMap((row, r) => row.map((value, c) => set(r + 1, c + 1, value)));
function cell(state, row, col) {
  const value = state.cells.find(c => c.sheetId === 1 && c.row === row && c.col === col)?.input;
  if (value == null) throw new Error("Missing source cell");
  return value;
}
const endpoint = (doc, namespace, key) => ({ doc, element: { named: { namespace, key } } });
const relationship = (doc, customer) => ({
  id: doc + "-owner", enabled: true, mode: "push", transform: "",
  source: endpoint(doc, "target", doc + "-case"), target: endpoint("accounts", "customer", customer),
});
const swatch = { id: "review", version: "1", value: "#ff0" };

function open(kv) {
  let now = ms("2026-12-20");
  const session = createSession({ actor, brain, storage: createKvStorage(kv, "finance"),
    sampleContext: () => sample.ctx, sampleRecordedAtMs: () => now,
    authorize: input => input.actor === actor && Object.hasOwn(apps, input.doc) });
  const book = doc => session.open(doc, createDurableSheet, { wasm: sheet });
  const apps = {
    sales: book("sales"), support: book("support"), accounts: book("accounts"),
    calls: book("calls"), forecast: book("forecast"),
    links: session.open("links", createDurableLink, { wasm: loadLinkWasm() }),
    colors: session.open("colors", createDurablePalette, { wasm: loadPaletteWasm() }),
    // A Table holds the declaration so the example works independently of the Selection PR.
    rules: session.open("rules", createDurableTable, { wasm: loadTableWasm() }),
  };
  const members = Object.values(apps);
  const history = openHistory(kv);

  // Deterministic fixtures with one writer. Each edit has a fixed base revision and request ID.
  async function seed() {
    for (const app of members) await app.create({ requestId: "init", ...sample });
    const write = (app, requestId, baseTx, edits, txMeta = sample.txMeta) =>
      app.apply({ requestId, baseTx, edits, txMeta, ctx: sample.ctx });
    await write(apps.rules, "define", "0", [
      { op: "createTable", name: "rules", columns: ["label", "runtime", "minimum"].map(name =>
        ({ name, kind: ["text"], required: true })) },
      { op: "insertRow", table: "rules", id: "large", values: {
        label: ["text", "Large balance"], runtime: ["text", "invoice-minor/1"], minimum: ["text", "10000"] } },
    ]);
    await write(apps.colors, "define", "0", [
      { op: "swatch", swatch },
      { op: "lens", lens: { id: "review", label: "Large balance", channel: "outline", priority: 1,
        swatchId: swatch.id, selection: { doc: "rules", id: "large", pin: await apps.rules.pin() } } },
    ]);
    await write(apps.links, "map", "0", [{ op: "add", links: [
      relationship("sales", "North"), relationship("support", "North")] }]);
    await write(apps.accounts, "balances", "0", grid([
      ["inv-1", "North", "12500"], ["inv-2", "North", "3750"], ["inv-3", "South", "5200"]]));
    await write(apps.forecast, "january", "0", grid([
      ["North", ms("2027-01-10")], ["South", ms("2027-01-12")]]));
    for (const [doc, day] of [["sales", "2026-12-22"], ["support", "2026-12-23"]]) {
      now = ms(day);
      const id = doc + "-case";
      const meta = palette.record({ eventId: id, gestureId: id, occurredAtMs: now,
        origin: "manual", operation: "apply", channel: "highlight", targets: [{ id, original: "Sheet1!A1" }],
        after: palette.mark(swatch) }, sample.txMeta);
      await write(apps[doc], "flag", "0", grid([[id, "yellow"]]), meta);
    }
    now = tuesday;
    // The synthetic call log explicitly attests to complete coverage through the review instant.
    await write(apps.calls, "coverage", "0", grid([[ms("2026-12-20"), String(BigInt(tuesday) + 1n)]]));
    await history.tag("finance", "Tuesday", members);
    now = ms("2026-12-30T10:00Z");
    await write(apps.accounts, "payment", "1", [set(1, 3, "5000")]);
    await write(apps.rules, "lower", "1", [{ op: "updateRow", table: "rules", id: "large",
      patch: { minimum: ["text", "5000"] } }]);
    await write(apps.links, "transfer", "1", [
      { op: "remove", linkId: "support-owner" }, { op: "add", links: [relationship("support", "South")] }]);
    await write(apps.colors, "recolor", "1", [{ op: "swatch", swatch: { ...swatch, version: "2", value: "#0f0" } }]);
    now = thursday;
    await write(apps.calls, "north-call", "1", [set(1, 2, String(BigInt(now) + 1n)),
      set(2, 1, "North"), set(2, 2, ms("2026-12-30T11:00Z"))]);
    await history.tag("finance", "Thursday", members);
  }

  // A tag supplies exact states. Retained source commits supply the actions leading up to them.
  async function cut(name) {
    const entries = await history.inspect("finance", name, members);
    return Object.fromEntries(entries.map(entry => [entry.pin.doc, entry]));
  }
  async function review() {
    const before = await cut("Tuesday"), after = await cut("Thursday");
    const journals = await Promise.all(["sales", "support"].map(doc =>
      palette.readJournal(apps[doc], periods.previousWeek, before[doc].pin)));
    if (journals.some(journal => !journal)) throw new Error("Highlight source unavailable");
    const flags = palette.query({ actor, color: { family: "yellow" }, ...periods.previousWeek }, journals,
      ({ source, id }) => cell(before[source].state, 1, 1) === id ? { open: "Sheet1!A1" } : undefined);
    if (flags.coverage !== "complete" || flags.uncertain.length) throw new Error("Incomplete highlights");

    function answer(data, graph, asOfMs) {
      const registry = registryAt(graph.links.state);
      const { groups, unresolved } = groupByCustomer(flags.results, doc => link.linksFrom(registry, doc), "accounts");
      if (unresolved.length) throw new Error("Unresolved ownership");
      const calls = data.calls.state;
      const coverage = { startMs: cell(calls, 1, 1), endMs: cell(calls, 1, 2) };
      const result = investigate(groups, { asOfMs, invoices: invoices(data.accounts.state),
        calls: calls.cells.some(c => c.row === 2) ? [{ customer: cell(calls, 2, 1), atMs: cell(calls, 2, 2) }] : [],
        callCoverage: new Map(groups.map(group => [group.customer, coverage])),
        renewals: [1, 2].map(row => ({ customer: cell(data.forecast.state, row, 1), atMs: cell(data.forecast.state, row, 2) })),
        renewalPeriod: periods.nextMonth });
      if (result.incomplete.length) throw new Error("Incomplete calls");
      return result.matches.map(row => ({ customer: row.customer, usdMinor: row.balances[0].openMinor }));
    }

    const lens = before.colors.state.records["lens/review"].lens;
    async function outlines(pin) {
      const selected = await history.reapply({ source: apps.rules, pin }, apps.accounts,
        [before, after].map(cut => ({ tx: cut.accounts.pin.tx })), (rules, sheet) => {
          const row = rules.tables[0].rows.find(r => r.id === lens.selection.id);
          const rule = Object.fromEntries(row.cells.map(c => [c.column, c.value[1]]));
          if (rule.runtime !== "invoice-minor/1") throw new Error("Unknown evaluator");
          return invoices(sheet).filter(i => BigInt(i.openMinor) >= BigInt(rule.minimum))
            .map(i => ({ source: "accounts", id: i.id }));
        });
      if (selected.status !== "Found") throw new Error(selected.status);
      return selected.results.map((result, index) => {
        if (result.status !== "Found") throw new Error(result.status);
        const data = [before, after][index];
        const visible = invoices(data.accounts.state).map(i => ({ source: "accounts", id: i.id }));
        const overlay = resolveLens(data.colors.state, lens.id, result.value);
        return { color: overlay.color, ids: project([overlay], visible).overlay.map(item => item.id) };
      });
    }
    const modeled = async recordedAtMs => {
      const result = await history.at(apps.accounts, { clockId: clock.clockId, runId: clock.runId,
        segmentId: clock.segmentId, clockMs: clock.positionMs, recordedAtMs });
      if (result.status !== "Found") throw new Error(result.status);
      return cell(result.point.state, 1, 3);
    };
    return {
      yellowTargets: flags.distinctTargetCount,
      tuesday: answer(before, before, tuesday),
      thursdayWithTuesdayOwners: answer(after, before, thursday),
      thursday: answer(after, after, thursday),
      pinnedRule: await outlines(lens.selection.pin),
      revisedRule: await outlines(after.rules.pin),
      sameModeledInstantUsdMinor: [await modeled(tuesday), await modeled(thursday)],
    };
  }
  return { seed, review };
}

// The example has three USD invoices at fixed rows. Use the application's row locator in a live workbook.
function invoices(state) {
  return [1, 2, 3].map(row => ({ id: cell(state, row, 1), customer: cell(state, row, 2),
    openMinor: cell(state, row, 3), currency: "USD" }));
}

const [, , command, file] = process.argv;
if (command !== "seed" && !(command === "review" && file && existsSync(file))) {
  throw new Error("Use seed or review <database from seed>");
}
const path = command === "seed" ? join(mkdtempSync(join(tmpdir(), "mayotray-finance-")), "review.sqlite") : file;
const storage = createSqliteKV({ path });
try {
  const review = open(storage);
  if (command === "seed") {
    await review.seed();
    console.log(path);
  } else {
    console.log(JSON.stringify(await review.review(), null, 2));
  }
} finally {
  storage.close();
}
