import { expect, it } from "vitest";
import { canonical } from "@mayotray/host";
import { createTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { create, ctx, done, input, item, list } from "./statement.mjs";

const kit = createTodos({ wasm: loadTodosWasm() });
const root = kit.init({ ctx }).state;
const apply = (state, ...edits) => kit.apply({ ...input(state), edits });
const due = "1706702400000";
const monthly = { kind: "monthly", mode: "from_due", interval: "1" };
const recurring = (recurrence, fields) => create("visit", { dueAtMs: due, checklist: [item("confirm", true)], recurrence, ...fields });
const start = (rule, fields) => apply(root, list("work"), recurring(rule, fields)).state;
const complete = state => apply(state, done("visit")).state;
const next = state => state.todos.find(t => t.recurringFromId === "visit");
const refused = (fn, code) => expect(fn).toThrow(expect.objectContaining({ code }));

it("spawns exactly once on a transition to done, preserves lead time, and exhausts future count", () => {
  const first = start({ ...monthly, remainingCount: 1 }, {
    scheduledAtMs: "1706698800000", metadata: { area: "north" }, assignee: "jo", labels: ["field"],
  });
  const state = complete(first);
  const successor = next(state);
  expect(complete(first)).toEqual(state);
  expect(successor).toMatchObject({
    id: "occurrence-2-1", dueAtMs: "1709208000000", scheduledAtMs: "1709204400000",
    status: "open", checklist: [item("confirm")], recurrence: { ...monthly, remainingCount: 0 },
    metadata: { area: "north" }, assignee: "jo", labels: ["field"],
  });
  expect(successor).not.toHaveProperty("completedAtMs");
  expect(state.todos.find(t => t.id === "visit")).toMatchObject({ completedAtMs: ctx.clockMs, checklist: [item("confirm", true)] });
  const again = kit.setStatus({ ...input(state), ctx: { ...ctx, clockMs: "1" }, todoId: "visit", status: "done" });
  expect(again.state.todos).toEqual(state.todos);
  expect(again.diff.changedInputs).toEqual([]);
  const open = apply(state, { op: "setStatus", todoId: "visit", status: "open" }).state;
  expect(open.todos.find(t => t.id === "visit")).not.toHaveProperty("completedAtMs");
  expect(complete(open).todos).toHaveLength(2);
  expect(apply(state, done(successor.id)).state.todos).toHaveLength(2);
  const retained = apply(state, { op: "deleteTodo", todoId: "visit", policy: "orphan" }).state;
  refused(() => apply(retained, recurring(monthly)), "DuplicateId");
});

it("checks exact due versus completion bases, inclusive cutoffs and generated ID collisions", () => {
  for (const [kind, unit] of [["daily", 86400000n], ["weekly", 604800000n], ["interval_ms", 1n]]) {
    for (const mode of ["from_due", "from_completion"]) {
      const base = BigInt(mode === "from_due" ? due : ctx.clockMs);
      const end = base + 3n * unit;
      const rule = { kind, mode, interval: "3", untilMs: String(end) };
      expect(next(complete(start(rule))).dueAtMs).toBe(String(end));
      expect(next(complete(start({ ...rule, untilMs: String(end - 1n) })))).toBeUndefined();
    }
  }
  const chain = apply(root, list("work"), create("occurrence-1-1"),
    create("visit", { recurrence: { ...monthly, mode: "from_completion" } }), done("visit")).state;
  expect(next(chain)).toMatchObject({ id: "occurrence-1-2", dueAtMs: String(Date.UTC(2024, 2, 1, 16)) });
  expect(next(complete(start({ kind: "interval_ms", mode: "from_due", interval: "7" }, { dueAtMs: "9007199254740993" }))))
    .toMatchObject({ dueAtMs: "9007199254741000" });
});

it("agrees with a UTC end-of-month oracle across leap centuries and negative times", () => {
  const dates = [];
  for (const year of [1899, 1900, 1969, 1999, 2000, 2023, 2024, 2099, 2100, 2400]) {
    for (let month = 0; month < 12; month++) {
      const interval = (year + month) % 14 + 1;
      const endOfMonth = (offset, day) => Date.UTC(year, month + offset, day, 23, 59, 59, 999);
      const start = endOfMonth(1, 0);
      const lastDay = new Date(endOfMonth(interval + 1, 0)).getUTCDate();
      const target = endOfMonth(interval, Math.min(new Date(start).getUTCDate(), lastDay));
      dates.push({ id: `v${dates.length}`, start: String(start), interval: String(interval), target: String(target) });
    }
  }
  const { state } = apply(root, list("work"), ...dates.flatMap(({ id, start, interval }) => [
    create(id, { dueAtMs: start, recurrence: { ...monthly, interval } }), done(id),
  ]));
  const spawned = new Map(state.todos.filter(t => t.recurringFromId).map(t => [t.recurringFromId, t.dueAtMs]));
  expect(spawned).toEqual(new Map(dates.map(({ id, target }) => [id, target])));
});

it("refuses invalid series and checked arithmetic overflow atomically", () => {
  for (const kind of ["daily", "weekly", "monthly", "interval_ms"]) {
    const state = start({ ...monthly, kind }, { dueAtMs: "9223372036854775807" });
    const prior = canonical(state);
    refused(() => complete(state), "Overflow");
    expect(canonical(state)).toBe(prior);
    refused(() => start({ ...monthly, kind, interval: "0" }), "InvalidRecurrence");
    refused(() => complete(start({ ...monthly, kind, interval: "9223372036854775807" })), "Overflow");
  }
  refused(() => apply(root, list("work"), create("t", { recurrence: monthly })), "InvalidRecurrence");
  refused(() => start({ ...monthly, interval: "9223372036854775808" }), "InvalidRequest");
  const state = start(monthly, { scheduledAtMs: "9223372036854775807" });
  refused(() => complete(state), "Overflow");
});
