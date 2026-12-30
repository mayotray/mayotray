import { describe, expect, it } from "vitest";
import { loadTodosWasm } from "@mayotray/todos/node";
import { exportTodoTxt, importTodoTxt } from "@mayotray/todos/todotxt";
import { exportVtodo, importVtodo, TodoInterchangeError } from "@mayotray/todos/vtodo";
import { exchange } from "./interchange.mjs";

const calendar = (...lines) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//tests//todos//EN", ...lines, "END:VCALENDAR", "",
].join("\r\n");
const task = (uid, ...lines) => ["BEGIN:VTODO", `UID:${uid}`, "DTSTAMP:20261229T000000Z", "SUMMARY:Work", ...lines, "END:VTODO"];

it("round trips real Wasm snapshots in both formats and runs the imported monthly rules", () => {
  const [ics, txt] = exchange(loadTodosWasm());
  expect(ics.text).toContain("BYMONTHDAY=28,29,30,31;BYSETPOS=-1");
  expect(ics.text).toContain("RELATED-TO;RELTYPE=PARENT:root");
  expect(ics.text).toContain("CATEGORIES:annual\\,report,two words,semi\\;colon\\\\,pat,across\\n");
  expect(ics.text.replaceAll("\r\n", "")).not.toMatch(/\r|\n/u);
  for (const line of ics.text.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  expect(ics.text).toContain("\r\n ");
  expect(txt.text).toContain("rec:+1m remaining:2 anchor-day:31 anchor-month:1");
  expect(txt.text).toContain("parent:root");
  expect(txt.text).toContain("x 2024-03-01 (C) closed");
});

describe("VTODO", () => {
  it("uses exact UID references independently of native IDs, and reads date values and text escapes", () => {
    const document = calendar(
      ...task("child@unit", "RELATED-TO;RELTYPE=\"PARENT\":root@unit", "STATUS:IN-PROCESS", "PRIORITY:2", "CATEGORIES:one\\,two,three"),
      ...task("uid-1", "PRIORITY:4"),
      ...task("root@unit", "DESCRIPTION:one\\Ntwo\\;three\\,four\\\\five", "PRIORITY:9",
        "DTSTART;VALUE=DATE:20240130", "DUE;VALUE=DATE:20240131", "RRULE:FREQ=MONTHLY;BYMONTHDAY=31;UNTIL=20240531"),
    );
    const { state, losses } = importVtodo(document);
    expect(losses).toEqual([]);
    expect(state.todos.map(row => row.id)).toEqual(["uid-1", "uid-2", "uid-3"]);
    expect(state.todos[1]).toMatchObject({ parentId: "uid-3", status: "in_progress", priority: 4, labels: ["one,two", "three"] });
    expect(state.todos[2]).toMatchObject({ notes: "one\ntwo;three,four\\five", dueAtMs: "1706659200000",
      recurrence: { interval: "1", mode: "from_due", anchorDay: 31, untilMs: "1717113600000" } });
    expect(exportVtodo(state).text).toContain("RELATED-TO;RELTYPE=PARENT:root@unit");
  });

  it.each([
    ["DAILY;INTERVAL=2", { kind: "daily", interval: "2" }],
    ["WEEKLY;COUNT=1", { kind: "weekly", remainingCount: 0 }],
    ["YEARLY;BYMONTH=2;BYMONTHDAY=29", { kind: "yearly", anchorDay: 29, anchorMonth: 2 }],
  ])("imports RRULE %s", (wire, recurrence) => {
    const { state } = importVtodo(calendar(...task("x", "DUE:20240229T120000Z", `RRULE:FREQ=${wire}`)));
    expect(state.todos[0].recurrence).toMatchObject(recurrence);
    const imported = importVtodo(exportVtodo(state).text);
    expect(imported.state.todos[0].recurrence).toEqual(state.todos[0].recurrence);
  });

  it("defaults to strict conversions and reports opt-in omissions", () => {
    const document = calendar(...task("a", "DUE:20261230T000000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE",
      "BEGIN:VALARM", "ACTION:DISPLAY", "END:VALARM", "X-EXTRA:field"));
    expect(() => importVtodo(document)).toThrow(TodoInterchangeError);
    const { losses, state } = importVtodo(document, { partial: true });
    expect(losses.map(loss => loss.detail)).toEqual(["VALARM component omitted", "X-EXTRA is not represented",
      "unsupported iCalendar recurrence or missing DUE; rule omitted"]);
    expect(state.todos[0].recurrence).toBeUndefined();
  });

  it.each([
    ["impossible dates", task("a", "DUE;VALUE=DATE:20260229")],
    ["duplicate singleton properties", task("a", "STATUS:COMPLETED", "STATUS:CANCELLED")],
    ["unknown TEXT escapes", task("a", "DESCRIPTION:no\\q")],
    ["malformed quoting", task("a", 'CATEGORIES;LANGUAGE="en:label')],
    ["out of range priorities", task("a", "PRIORITY:10")],
    ["date constraints", task("a", "DUE:20261229T120000Z", "DTSTART:20261229T120001Z")],
    ["duplicate RRULE parts", task("a", "DUE:20261229T120000Z", "RRULE:FREQ=DAILY;INTERVAL=1;INTERVAL=2")],
    ["COUNT with UNTIL", task("a", "DUE:20261229T120000Z", "RRULE:FREQ=DAILY;COUNT=2;UNTIL=20270129T120000Z")],
    ["malicious folds", task("a", "DESCRIPTION:long", ` ${"x".repeat(32769)}`)],
    ["unresolvable timezone", task("a", "DUE;TZID=Local:20261229T120000")],
    ["missing parents", task("a", "RELATED-TO;RELTYPE=PARENT:b")],
    ["cyclic relationships", [...task("a", "RELATED-TO:b"), ...task("b", "RELATED-TO:a")]],
  ])("refuses %s even in partial mode", (_, event) => {
    expect(() => importVtodo(calendar(...event), { partial: true })).toThrow(TodoInterchangeError);
  });
});

describe("todo.txt", () => {
  it("parses priority, creation/completion dates, projects, contexts and rec extensions", () => {
    const line = "x 2026-12-30 2026-12-28 (A) Fix lock +project +section @context due:2026-12-31 rec:+1m id:t1";
    const { state } = importTodoTxt(`${line}\r\n(D) Attach +project @context id:task-1 parent:t1\r\nClean +project\r\n`);
    expect(state.todos[0]).toMatchObject({ status: "done", priority: 4, listId: "project", sectionId: "section",
      labels: ["context"], dueAtMs: "1798675200000", completedAtMs: "1798588800000",
      metadata: { interchangeCreatedAtMs: "1798416000000" }, recurrence: { anchorDay: 31, kind: "monthly" } });
    expect(state.todos.map(row => [row.id, row.priority, row.parentId])).toEqual([
      ["t1", 4, undefined], ["task-1", 1, "t1"], ["task-2", 0, undefined],
    ]);
    expect(exportTodoTxt(state).text).toContain(line.replace(" id:t1", " anchor-day:31 anchor-month:12 id:t1"));
  });

  it("does not allow titles to inject tasks, tags, or dates", () => {
    const { state } = importTodoTxt("Plain id:a\n");
    const title = "(A) x 2026-12-30 @not-a-label +wrong id:fake\nx 1000-12-31";
    const injected = { ...state, todos: [{ ...state.todos[0], title }] };
    const { text } = exportTodoTxt(injected);
    expect(text.split("\n")).toHaveLength(2);
    expect(importTodoTxt(text).state.todos[0]).toMatchObject({ title, id: "a", labels: [], status: "open" });
  });

  it.each([
    "Work due:2026-02-29", "Work due:", "Work id:a id:b", "Work id:a\nOther id:a", "Work rec:+0m",
    "Work rec:+9223372036854775808m due:2026-12-31", "Work parent:not-found", "Work title:%F0",
    "Work due:2026-12-30 due-ms:0", "x 2026-12-30 (A) Work status:open", "Work \u0000",
    "Work rec:+1m", `Work ${"x".repeat(32769)}`,
  ])("refuses malformed input %# even in partial mode", input => {
    expect(() => importTodoTxt(input, { partial: true })).toThrow(TodoInterchangeError);
  });

  it("reports unknowable completion dates and unsupported fields only in partial mode", () => {
    expect(() => importTodoTxt("x Item ref:123\n")).toThrow(TodoInterchangeError);
    const { state, losses } = importTodoTxt("x Item ref:123\n", { partial: true });
    expect(state.todos[0]).toMatchObject({ status: "done", completedAtMs: "0" });
    expect(losses).toHaveLength(2);
    const { state: withNotes } = importVtodo(calendar(...task("a", "DESCRIPTION:notes")));
    expect(() => exportTodoTxt(withNotes)).toThrow(TodoInterchangeError);
    expect(exportTodoTxt(withNotes, { partial: true }).losses).toEqual([
      { location: "todo/a", detail: "notes are not represented in todo.txt" },
    ]);
  });
});
