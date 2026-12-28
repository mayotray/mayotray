import assert from "node:assert/strict";
import { CalendarError, calendarEvent, createCalendar, localDateTime } from "@mayotray/calendar";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { HostError } from "@mayotray/host";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { PlanError, createPlan } from "@mayotray/plan";
import { loadPlanWasm } from "@mayotray/plan/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const date = day => ({ year: 2027, month: 3, day });
const local = (day, hour, minute) => localDateTime(date(day), hour, minute);
const ms = (day, hour = 0) => String(Date.UTC(2027, 2, day, hour));
const source = snapshot => ({ kind: "snapshot", snapshot });
const args = (state, extra = {}) => ({ source: source(state), limit: 32, skip: 0, ...extra });
const example = (input, output) => ({ input, output });
const apply = (kit, state, edits, context = ctx) => kit.apply({ state, baseTx: state.tx, ctx: context, edits });
function page(rows, { limit, skip }) {
  const slice = rows.slice(skip, skip + limit);
  return { rows: slice, total: rows.length, omitted: rows.length - slice.length };
}

function audit(state, input, ErrorType, findings) {
  let rows;
  try {
    rows = findings();
  } catch (error) {
    if (!(error instanceof ErrorType)) throw error;
    rows = [{ kind: "refusal", code: error.code, details: error.details }];
  }
  return { tx: state.tx, clean: rows.length === 0, ...page(rows, input) };
}

let calendar;
function calendarSetup() {
  if (calendar) return calendar;
  const kit = createCalendar(loadCalendarWasm());
  const event = (id, start, extra = {}) => ({
    op: "upsertEvent",
    event: calendarEvent({ id, calendarId: "team", start, durationMs: "3600000", ...extra }),
  });
  const chicago = "America/Chicago";
  const bytes = "545a69663200000000000000000000000000000000000000000000000000000000000000000000010000000100000000000000" +
    "545a696632000000000000000000000000000000000000000000000000000000000000040000000200000008000000006b36ec80000000006b964900000000006ccffff0000000006d18200000010000ffffaba00004ffffb9b0010043445400435354000a0a";
  const { state } = apply(kit, kit.init({ ctx }).state, [
    { op: "createCalendar", calendar: { id: "team", name: "Team" } },
    { op: "createCalendar", calendar: { id: "room", name: "Small Room" } },
    { op: "registerZone", zone: { id: chicago, source: { mode: "tzif", bytes } } },
    { op: "defineHolidaySet", holidaySet: { id: "office", dates: [date(15)] } },
    event("handoff", local(13, 13), { rrule: "FREQ=DAILY;COUNT=3", exdates: [local(15, 13)] }),
    event("tentative", local(13, 13, 30), { tentative: true }),
    event("local", local(13, 2, 30), { zone: chicago, gap: "shift", rrule: "FREQ=DAILY;COUNT=3" }),
  ], { ...ctx, timeZone: chicago });
  return calendar = { kit, state, window: { startMs: ms(13), endMs: ms(16) }, edits: [{ op: "deleteEvent", eventId: "tentative" }] };
}

function calendarAudit(kit, state, input) {
  return audit(state, input, CalendarError, () => {
    kit.validate({ state });
    const empty = kit.init({ ctx: { ...state.ctx, timeZone: "UTC" } }).state;
    const delta = kit.proposalDelta({ state: empty, target: state, ...input.window });
    const shifted = new Set(state.events.filter(event => event.gap === "shift").map(event => event.id));
    return [
      ...delta.added.map(pair => ({ kind: "conflict", pair })),
      ...kit.expand({ state, ...input.window }).flatMap(occurrence => {
        if (!shifted.has(occurrence.eventId)) return [];
        const { eventId, recurrenceId } = occurrence;
        const trace = kit.trace({ state, eventId, recurrenceId });
        return trace.reason === "shifted" ? [{ kind: "shift", occurrence, trace }] : [];
      }),
    ];
  });
}

function calendarImpact(kit, state, input) {
  const select = state => {
    const { kind, id } = input.selector;
    const inZone = new Set(state.events.filter(event => event.zone === id).map(event => event.id));
    return page(kit.expand({ state, ...input.window }).filter(row =>
      kind === "event" ? row.eventId === id : kind === "calendar" ? row.calendarId === id : inZone.has(row.eventId)), input);
  };
  const output = { tx: state.tx, ...select(state) };
  if (!input.edits) return output;
  const { state: target } = apply(kit, state, input.edits, state.ctx);
  const { added, resolved, ...counts } = kit.proposalDelta({ state, target, ...input.window });
  return { ...output, after: select(target), delta: { ...counts, added: page(added, input), resolved: page(resolved, input) } };
}

let ledger;
function ledgerSetup() {
  if (ledger) return ledger;
  const kit = createLedger({ wasm: loadLedgerWasm() });
  const debit = accountId => ({ accountId, amount: "12001", currency: "USD", side: "debit" });
  const credit = accountId => ({ accountId, amount: "12001", currency: "USD", side: "credit" });
  const { state } = apply(kit, kit.init({ ctx }).state, [
    { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "earned", kind: "income", currency: "USD" },
    { op: "post", id: "deposit", date: "2027-03-12", lines: [debit("cash"), credit("earned")] },
    { op: "reverse", id: "return", date: "2027-03-13", entryId: "deposit" },
    { op: "closePeriod", through: "2027-03-13" },
  ]);
  const edits = [
    { op: "post", id: "replacement", date: "2027-03-15", lines: [debit("cash"), credit("earned")] },
    { op: "closePeriod", through: "2027-03-15" },
  ];
  return ledger = { kit, state, edits };
}

function ledgerAudit(kit, state, input) {
  return audit(state, input, HostError, () => {
    kit.validate({ state });
    return kit.trialBalance({ state }).totals.filter(row => row.debits !== row.credits)
      .map(totals => ({ kind: "imbalance", totals }));
  });
}

function ledgerImpact(kit, state, input) {
  const select = state => {
    const { kind, accountId, entryId, through } = input.selector;
    if (kind === "account") {
      if (!state.accounts.some(account => account.id === accountId)) return page([], input);
      return page(kit.accountLedger({ state, accountId }).map(posting => ({ kind: "posting", posting })), input);
    }
    const present = state.entries.find(entry => entry.id === entryId);
    const entries = state.entries.filter(entry => kind === "period" ? entry.date <= through :
      entry.id === entryId || entry.reverses === entryId || entry.id === present?.reverses);
    return page([
      ...entries.map(entry => ({ kind: "entry", entry })),
      ...(kind === "period" ? state.closes.filter(close => close.through <= through).map(close => ({ kind: "close", close })) : []),
    ], input);
  };
  const output = { tx: state.tx, ...select(state) };
  if (!input.change) return output;
  const { state: target } = apply(kit, state, input.change.edits, input.change.ctx);
  const balances = state => new Map(kit.trialBalance({ state }).rows.map(balance => [balance.accountId, balance]));
  const before = balances(state), after = balances(target);
  const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap(accountId => {
    const a = before.get(accountId) ?? null, b = after.get(accountId) ?? null;
    return JSON.stringify(a) === JSON.stringify(b) ? [] : [{ accountId, before: a, after: b }];
  });
  return { ...output, after: select(target), balanceChanges: page(changes, input),
    lock: { before: state.closes.at(-1) ?? null, after: target.closes.at(-1) ?? null } };
}

let plan;
function planSetup() {
  if (plan) return plan;
  const kit = createPlan({ wasm: loadPlanWasm() });
  const base = kit.init({ ctx, calendar: { start: date(12) } }).state;
  const { state } = apply(kit, base, [
    { op: "upsertResource", resource: { id: "crew", capacity: 1 } },
    { op: "upsertTask", task: { id: "design", durationHours: 4, assignments: [{ resource: "crew", units: 1 }] } },
    { op: "upsertTask", task: { id: "inspect", durationHours: 3, assignments: [{ resource: "crew", units: 1 }] } },
    { op: "upsertTask", task: { id: "release", constraint: { kind: "ASAP" }, dependencies: [{ from: "design", kind: "FS" }] } },
  ]);
  const design = state.tasks.find(task => task.id === "design");
  const edits = [{ op: "upsertTask", task: { ...design, durationHours: 6, progress: 25 } }];
  return plan = { kit, state, edits };
}

function planAudit(kit, state, input) {
  return audit(state, input, PlanError, () => {
    kit.validate({ state });
    return kit.schedule({ state }).conflicts.map(overload => ({ kind: "overload", overload }));
  });
}

function planComparison(kit, state, baseline, input) {
  const result = kit.compare({ state, baseline });
  const summary = ({ finishMs, makespan }) => ({ finishMs, makespan });
  return {
    baseline: summary(result.baseline), current: summary(result.current), makespanDelta: result.makespanDelta,
    ...page([
      ...result.shifts.map(shift => ({ kind: "shift", shift })),
      ...result.delayedMilestones.map(shift => ({ kind: "delayedMilestone", shift })),
      ...result.enteredCritical.map(id => ({ kind: "enteredCritical", id })),
      ...result.leftCritical.map(id => ({ kind: "leftCritical", id })),
      ...result.progressChanges.map(change => ({ kind: "progress", change })),
    ], input),
  };
}

function planImpact(kit, state, input) {
  const { kind, id } = input.selector;
  const touched = new Set(kind === "task" ? [id] :
    state.tasks.filter(task => task.assignments?.some(({ resource }) => resource === id)).map(task => task.id));
  const successors = new Map();
  for (const task of state.tasks) {
    for (const dependency of task.dependencies ?? []) {
      const next = successors.get(dependency.from) ?? [];
      next.push(task.id);
      successors.set(dependency.from, next);
    }
  }
  for (const task of touched) {
    for (const dependent of successors.get(task) ?? []) touched.add(dependent);
  }
  const output = { tx: state.tx, ...page(kit.schedule({ state }).tasks.filter(task => touched.has(task.id)), input) };
  if (!input.change) return output;
  const { state: target } = apply(kit, state, input.change.edits, input.change.ctx);
  return { ...output, comparison: planComparison(kit, target, state, input) };
}

export const fixtures = {
  "mayotray.calendar.inspect": async () => {
    const { kit, state } = calendarSetup();
    const input = args(state);
    const { tx } = kit.validate({ state });
    const { calendars, events, holidaySets, zones } = state;
    const rows = [
      ...calendars.map(calendar => ({ kind: "calendar", calendar })),
      ...events.map(({ id, calendarId, zone, rrule, rdates, busy }) => ({
        kind: "event", id, calendarId, zone, recurring: rrule !== null || rdates.length > 0, busy,
      })),
      ...holidaySets.map(({ id, dates }) => ({ kind: "holidaySet", id, dateCount: dates.length })),
      ...zones.map(({ id, source }) => ({ kind: "zone", id, mode: source.mode })),
    ];
    const counts = { calendars: calendars.length, events: events.length, holidaySets: holidaySets.length, zones: zones.length };
    return [example(input, { tx, counts, ...page(rows, input) })];
  },
  "mayotray.calendar.audit": async () => {
    const { kit, state, window } = calendarSetup();
    const input = args(state, { window });
    const output = calendarAudit(kit, state, input);
    assert.deepEqual(output.rows.map(row => row.kind), ["conflict", "shift"]);
    const invalid = args(state, { window: { startMs: window.startMs, endMs: window.startMs } });
    const refused = calendarAudit(kit, state, invalid);
    assert.equal(refused.rows[0]?.kind, "refusal");
    return [example(input, output), example(invalid, refused)];
  },
  "mayotray.calendar.trace": async () => {
    const { kit, state } = calendarSetup();
    return [local(13, 13), local(15, 13)].map(recurrenceId => {
      const query = { eventId: "handoff", recurrenceId };
      const input = args(state, { query });
      return example(input, { tx: state.tx, ...page([kit.trace({ state, ...query })], input) });
    });
  },
  "mayotray.calendar.impact": async () => {
    const { kit, state, window, edits } = calendarSetup();
    const changed = args(state, { window, selector: { kind: "calendar", id: "team" }, edits });
    const zone = args(state, { window, selector: { kind: "zone", id: "America/Chicago" }, limit: 1, skip: 1 });
    const output = calendarImpact(kit, state, changed);
    assert.equal(output.delta.resolvedSoft, 1);
    return [example(changed, output), example(zone, calendarImpact(kit, state, zone))];
  },
  "mayotray.calendar.preview": async () => {
    const { kit, state, window, edits } = calendarSetup();
    const input = args(state, { window, ctx: state.ctx, edits, skip: 1 });
    const { state: target, diff } = apply(kit, state, input.edits, input.ctx);
    const result = calendarAudit(kit, target, input);
    assert.equal(result.clean, false);
    assert.equal(result.rows.length, 0);
    return [example(input, { diff, audit: result })];
  },
  "mayotray.calendar.expand": async () => {
    const { kit, state, window } = calendarSetup();
    const input = args(state, { window, limit: 2, skip: 1 });
    return [example(input, { tx: state.tx, ...page(kit.expand({ state, ...window }), input) })];
  },
  "mayotray.calendar.proposeSlots": async () => {
    const { kit, state } = calendarSetup();
    const query = {
      startMs: ms(16, 9), endMs: ms(16, 10), durationMs: "1800000", stepMs: "1800000", meetingId: "sync",
      participants: [{ calendarId: "team", hours: { startMinute: 540, endMinute: 1020 } }],
      rooms: [{ calendarId: "room", capacity: 2 }],
    };
    const input = args(state, { query });
    const { proposals, searched, feasible } = kit.proposeSlots({ state, ...query });
    assert(proposals.length > 0);
    return [example(input, { tx: state.tx, searched, feasible, ...page(proposals, input) })];
  },
  "mayotray.ledger.inspect": async () => {
    const { kit, state } = ledgerSetup();
    const input = args(state);
    const { tx } = kit.validate({ state });
    const { accounts, entries, closes } = state;
    const rows = [
      ...accounts.map(account => ({ kind: "account", account })),
      ...entries.map(({ id, date, lines, reverses }) => ({
        kind: "entry", id, date, lineCount: lines.length, ...(reverses === undefined ? {} : { reverses }),
      })),
      ...closes.map(close => ({ kind: "close", close })),
    ];
    const counts = { accounts: accounts.length, entries: entries.length, closes: closes.length };
    return [example(input, { tx, counts, ...page(rows, input) })];
  },
  "mayotray.ledger.audit": async () => {
    const { kit, state } = ledgerSetup();
    const invalid = structuredClone(state);
    invalid.entries[0].lines[0].amount = "7";
    const input = args(state), malformed = args(invalid);
    const refused = ledgerAudit(kit, invalid, malformed);
    assert.equal(refused.rows[0]?.code, "UnbalancedEntry");
    return [example(input, ledgerAudit(kit, state, input)), example(malformed, refused)];
  },
  "mayotray.ledger.trace": async () => {
    const { kit, state } = ledgerSetup();
    const query = { accountId: "cash" };
    const input = args(state, { query });
    const { postings, ...evidence } = kit.explainBalance({ state, ...query });
    assert.equal(postings[0]?.reversedBy, "return");
    return [example(input, { ...evidence, ...page(postings, input) })];
  },
  "mayotray.ledger.impact": async () => {
    const { kit, state, edits } = ledgerSetup();
    const period = args(state, { selector: { kind: "period", through: "2027-03-15" }, change: { ctx, edits } });
    const entry = args(state, { selector: { kind: "entry", entryId: "deposit" } });
    const account = args(state, { selector: { kind: "account", accountId: "cash" }, limit: 1, skip: 1 });
    const result = ledgerImpact(kit, state, period);
    assert.notDeepEqual(result.lock.before, result.lock.after);
    assert(result.balanceChanges.rows.length > 0);
    return [example(period, result), example(entry, ledgerImpact(kit, state, entry)), example(account, ledgerImpact(kit, state, account))];
  },
  "mayotray.ledger.preview": async () => {
    const { kit, state, edits } = ledgerSetup();
    const input = args(state, { ctx, edits });
    const { state: target, diff } = apply(kit, state, edits);
    return [example(input, { diff, audit: ledgerAudit(kit, target, input) })];
  },
  "mayotray.ledger.trialBalance": async () => {
    const { kit, state } = ledgerSetup();
    const asOfDate = "2027-03-12";
    const input = args(state, { asOfDate, limit: 1 });
    const { tx, rows, totals } = kit.trialBalance({ state, asOfDate });
    return [example(input, { tx, ...page(rows, input), currencyTotals: page(totals, input) })];
  },
  "mayotray.ledger.accountLedger": async () => {
    const { kit, state } = ledgerSetup();
    const query = { accountId: "cash" };
    const input = args(state, { query });
    return [example(input, { tx: state.tx, ...page(kit.accountLedger({ state, ...query }), input) })];
  },
  "mayotray.plan.inspect": async () => {
    const { kit, state } = planSetup();
    const input = args(state);
    const { tx } = kit.validate({ state });
    const counts = {
      tasks: state.tasks.length, resources: state.resources.length,
      dependencies: state.tasks.reduce((count, task) => count + (task.dependencies?.length ?? 0), 0),
      assignments: state.tasks.reduce((count, task) => count + (task.assignments?.length ?? 0), 0),
    };
    const rows = [
      ...state.tasks.map(({ id, durationDays, durationHours, progress, dependencies, assignments }) => ({
        kind: "task", id, durationDays, durationHours, progress, dependencyCount: dependencies?.length ?? 0, assignmentCount: assignments?.length ?? 0,
      })),
      ...state.resources.map(resource => ({ kind: "resource", resource })),
    ];
    return [example(input, { tx, counts, ...page(rows, input) })];
  },
  "mayotray.plan.audit": async () => {
    const { kit, state } = planSetup();
    const input = args(state);
    const invalid = structuredClone(state);
    invalid.tasks.find(task => task.id === "design").dependencies = [{ from: "release", kind: "FS", lag: 0 }];
    const malformed = args(invalid);
    const refused = planAudit(kit, invalid, malformed);
    assert.equal(refused.rows[0]?.code, "CycleDetected");
    return [example(input, planAudit(kit, state, input)), example(malformed, refused)];
  },
  "mayotray.plan.trace": async () => {
    const { kit, state } = planSetup();
    const taskId = "release";
    const input = args(state, { taskId });
    const { tasks, criticalEdges } = kit.schedule({ state });
    const task = state.tasks.find(task => task.id === taskId);
    const timing = tasks.find(task => task.id === taskId) ?? null;
    const rows = [
      ...(task?.dependencies ?? []).map(dependency => ({ kind: "predecessor", dependency })),
      ...criticalEdges.filter(edge => edge.to === taskId).map(edge => ({ kind: "criticalEdge", edge })),
    ];
    return [example(input, { tx: state.tx, timing, constraint: task?.constraint ?? null, ...page(rows, input) })];
  },
  "mayotray.plan.impact": async () => {
    const { kit, state, edits } = planSetup();
    const task = args(state, { selector: { kind: "task", id: "design" }, change: { ctx, edits } });
    const resource = args(state, { selector: { kind: "resource", id: "crew" } });
    const output = planImpact(kit, state, task);
    assert(output.rows.some(row => row.id === "release"));
    assert(output.comparison.rows.some(row => row.kind === "progress"));
    return [example(task, output), example(resource, planImpact(kit, state, resource))];
  },
  "mayotray.plan.preview": async () => {
    const { kit, state, edits } = planSetup();
    const input = args(state, { ctx, edits });
    const { state: target, diff } = apply(kit, state, edits);
    const result = planAudit(kit, target, input);
    assert.equal(result.rows[0]?.kind, "overload");
    return [example(input, { diff, audit: result })];
  },
  "mayotray.plan.schedule": async () => {
    const { kit, state } = planSetup();
    const input = args(state);
    const { tasks, criticalTasks, criticalEdges, conflicts, finishMs, makespan } = kit.schedule({ state });
    const rows = [
      ...tasks.map(timing => ({ kind: "task", timing })),
      ...criticalTasks.map(id => ({ kind: "criticalTask", id })),
      ...criticalEdges.map(edge => ({ kind: "criticalEdge", edge })),
      ...conflicts.map(overload => ({ kind: "overload", overload })),
    ];
    return [example(input, { tx: state.tx, finishMs, makespan, ...page(rows, input) })];
  },
  "mayotray.plan.compare": async () => {
    const { kit, state: baseline, edits } = planSetup();
    const { state } = apply(kit, baseline, edits);
    const input = args(state, { baseline });
    return [example(input, { tx: state.tx, comparison: planComparison(kit, state, baseline, input) })];
  },
};
