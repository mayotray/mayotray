import { expect, it } from "vitest";
import { canonical, compareRows, compileBuild, HostError, run } from "@mayotray/host";
import { createTodos, fromRows, projectPatch, TodosError, toRows } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { create, ctx, done, edits, exercise, externalRef, input, item, list, section } from "./statement.mjs";
import { richBoard } from "./scale.mjs";

const wasm = compileBuild(loadTodosWasm());
const kit = createTodos({ wasm });
const root = kit.init({ ctx }).state;
const apply = (state, ...edits) => kit.apply({ ...input(state), edits });
const start = (...edits) => apply(root, list("work"), ...edits).state;
const board = apply(root, ...edits).state;
const ids = (state, filter) => kit.query({ state, ...filter }).items.map(t => t.id);
const refused = (fn, code, details = {}) => expect(fn).toThrow(expect.objectContaining({
  code, details: expect.objectContaining(details),
}));
const min = "-9223372036854775808", max = "9223372036854775807";
const move = (todoId, fields) => ({ op: "reorderTodo", todoId, ...fields });
const patch = (todoId, fields) => ({ op: "updateTodo", todoId, patch: fields });
const toggle = { op: "toggleChecklistItem", todoId: "report", itemId: "proof" };

function fullDiff(before, state) {
  const rows = new Map();
  for (const { relation, key, body } of toRows(before)) rows.set(`${relation}/${key}`, { relation, key, before: body, after: null });
  for (const { relation, key, body } of toRows(state)) {
    const prior = rows.get(`${relation}/${key}`)?.before ?? null;
    rows.set(`${relation}/${key}`, { relation, key, before: prior, after: body });
  }
  return [...rows.values()].filter(row => row.before !== row.after).sort(compareRows);
}

it("accepts raw frames in any metadata order, and emits canonical bytes including paged projections", () => {
  expect(kit.info()).toEqual({ abi: 1, kit: "mayotray.todos", schema: 1, hooks: [],
    capabilities: ["apply", "fork", "init", "query", "summary", "tree", "validate"] });
  const raw = text => Buffer.from(run(wasm, Buffer.from(text), { initialOutputCapacity: 1 })).toString();
  const metadata = { z: "last", location: "é", a: "first", "9": "nine", "11": "eleven" };
  const frame = { op: "apply", v: 1, ...input(root), edits: [
    { op: "upsertList", list: { id: "work", name: "Work", metadata } }, create("task", { metadata }),
  ] };
  const response = raw(JSON.stringify(frame));
  expect(response).toBe(raw(canonical(frame)));
  const { state } = JSON.parse(response).value;
  state.lists[0].metadata = metadata;
  state.todos[0].metadata = metadata;
  for (const extra of [{ op: "fork" }, { op: "tree", listId: "work" }, { op: "query" }]) {
    const request = { v: 1, ...extra, state };
    const result = raw(JSON.stringify(request));
    expect(result).toBe(canonical(JSON.parse(result)));
    expect(result).toBe(raw(canonical(request)));
  }
  for (const text of ['{"op":"info","v":1,"v":1}', '{"op":"info","v":1,"kind":"primitive"}']) {
    expect(JSON.parse(raw(text)).code).toBe("InvalidRequest");
  }
  expect(JSON.parse(raw('{"op":"info","v":2}')).code).toBe("UnsupportedVersion");
  expect(kit.fork({ state })).toEqual({ state: { ...state, tx: "0" } });
  expect(exercise(loadTodosWasm()).summary.total).toBe(5);
});

it("filters scoped kanban work, paginates across sections, and counts overdue open work strictly", () => {
  const filter = { listId: "work", assignee: "pat", sectionId: "backlog", label: "monthly", externalRef, status: "open",
    dueBeforeMs: "1706702400001", dueAfterMs: "1706702399999", overdueAsOfMs: ctx.clockMs, parentId: "" };
  expect(ids(board, filter)).toEqual(["report"]);
  for (const mismatch of [{ externalRef: { kind: "task", id: externalRef.id } }, { dueAfterMs: "1706702400000" },
    { dueBeforeMs: "1706702400000" }, { overdueAsOfMs: "1706702400000" }, { label: "other" }, { status: "done" }]) {
    expect(ids(board, { ...filter, ...mismatch })).toEqual([]);
  }
  const { state } = kit.archiveList({ ...input(board), listId: "private" });
  expect(ids(state, { includeArchived: true })).toEqual(["errand", "report", "draft", "outline"]);
  expect(ids(state, { parentId: "report" })).toEqual(["draft"]);
  const first = kit.query({ state, limit: 2 });
  expect(first.items.map(t => t.id)).toEqual(["report", "draft"]);
  const last = kit.query({ state, cursor: first.nextCursor, limit: 2 });
  expect(last).toEqual({ items: [state.todos.find(t => t.id === "outline")] });
  refused(() => kit.query({ state, cursor: "errand" }), "InvalidPosition");
  const updated = apply(state, { op: "setStatus", todoId: "report", status: "in_progress" }, done("draft"),
    patch("outline", { dueAtMs: "1" }), { op: "setStatus", todoId: "outline", status: "cancelled" }).state;
  expect(kit.summary({ state: updated, asOfMs: ctx.clockMs })).toEqual({
    total: 4, overdue: 1, byList: { private: 1, work: 3 }, byStatus: { open: 1, in_progress: 1, done: 1, cancelled: 1 },
    byAssignee: { "": 3, pat: 1 }, byPriority: { 0: 3, 1: 0, 2: 0, 3: 0, 4: 1 },
  });
});

it("rolls up descendants and refuses the exact new cycle without committing any sibling edits", () => {
  const state = apply(board, toggle, done("outline")).state;
  const { nodes } = kit.tree({ state, listId: "work" });
  expect(nodes.map(n => [n.todo.id, n.depth, n.subtaskTotal, n.subtaskDone, n.checklistTotal, n.checklistDone]))
    .toEqual([["report", 0, 2, 1, 2, 2], ["draft", 1, 1, 1, 1, 1], ["outline", 2, 0, 0, 0, 0]]);
  const before = canonical(state);
  refused(() => apply(state, toggle, move("report", { parentId: "outline" })),
    "CycleDetected", { path: ["report", "outline", "draft", "report"] });
  refused(() => apply(state, move("report", { parentId: "report" })), "CycleDetected", { path: ["report", "report"] });
  refused(() => apply(state, move("report", { parentId: "errand" })), "InvalidParent");
  refused(() => apply(state, move("errand", { sectionId: "review" })), "UnknownSection");
  expect(canonical(state)).toBe(before);
  const moved = apply(state, move("draft", { parentId: "", sectionId: "" })).state;
  expect(ids(moved, { sectionId: "", parentId: "", listId: "work" })).toEqual(["draft"]);
  const deep = start(...Array.from({ length: 33 }, (_, i) => create(`n${i}`, i ? { parentId: `n${i - 1}` } : {})));
  expect(kit.tree({ state: deep, listId: "work" }).nodes.at(-1).depth).toBe(32);
  refused(() => apply(deep, create("more", { parentId: "n32" })), "LimitExceeded", { reason: "depth", observed: 33, limit: 32 });
});

it("moves an entire subtree across lists without restamping it or breaking recurrence lineage", () => {
  const project = { op: "upsertSection", section: { id: "project", listId: "private", name: "Filed", rank: "A" } };
  const state = apply(board, project, create("filed", { listId: "private", sectionId: "project" }),
    toggle, done("outline"), done("report")).state;
  const successor = state.todos.find(todo => todo.recurringFromId === "report");
  const destination = { listId: "private", sectionId: "project" };
  const result = kit.moveTodo({ ...input(state), ctx: { ...ctx, clockMs: "1" }, todoId: "report",
    ...destination, beforeId: "filed" });
  const find = (s, id) => s.todos.find(t => t.id === id);
  for (const id of ["report", "draft", "outline"]) {
    const row = find(result.state, id);
    expect(row).toEqual({ ...find(state, id), ...destination, rank: row.rank });
  }
  expect(ids(result.state, destination)).toEqual(["report", "filed", "draft", "outline"]);
  expect(find(result.state, successor.id)).toEqual(successor);
  expect(result.diff.changedInputs.map(c => c.element.named.key)).toEqual(["todo/draft", "todo/outline", "todo/report"]);
  expect(result.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["summary", "tree/private", "tree/work"]);
  expect(projectPatch({ before: state, ...result })).toEqual(fullDiff(state, result.state));
  expect(fromRows(toRows(result.state))).toEqual(result.state);
  const reopened = apply(result.state, { op: "setStatus", todoId: "report", status: "open" }, done("report"));
  expect(reopened.state.todos.filter(t => t.recurringFromId === "report")).toEqual([successor]);
  const next = kit.moveTodo({ ...input(reopened.state), todoId: successor.id, ...destination });
  expect(find(next.state, successor.id)).toMatchObject({ ...destination, recurringFromId: "report" });

  expect(kit.moveTodo({ ...input(state), todoId: "draft", listId: "private" }).state.todos.find(t => t.id === "draft"))
    .not.toHaveProperty("parentId");
  expect(kit.moveTodo({ ...input(state), todoId: "draft", listId: "private", parentId: "filed" })
    .state.todos.find(t => t.id === "draft")).toMatchObject({ parentId: "filed" });
  refused(() => kit.moveTodo({ ...input(state), todoId: "draft", ...destination, parentId: "report" }), "InvalidParent");
  refused(() => kit.moveTodo({ ...input(state), todoId: "draft", ...destination, beforeId: "report" }), "InvalidPosition");
  refused(() => kit.moveTodo({ ...input(state), todoId: "draft", listId: "missing" }), "UnknownList");
  refused(() => kit.moveTodo({ ...input(state), todoId: "draft", listId: "private", sectionId: "review" }), "UnknownSection");
});

it("keeps section moves coherent and groups tied section and list ranks before paginating", () => {
  const moved = apply(board, move("report", { sectionId: "" }));
  expect(kit.tree({ state: moved.state, listId: "work" }).nodes.map(n => [n.todo.id, n.todo.sectionId, n.depth]))
    .toEqual([["report", undefined, 0], ["draft", undefined, 1], ["outline", undefined, 2]]);
  expect(moved.diff.changedInputs.map(c => c.element.named.key)).toEqual(["todo/draft", "todo/outline", "todo/report"]);
  expect(projectPatch({ before: board, ...moved })).toEqual(fullDiff(board, moved.state));
  const others = apply(board, section("review", "A"), create("later", { sectionId: "backlog" }),
    { op: "upsertSection", section: { id: "filed", listId: "private", name: "Filed", rank: "A" } },
    create("p1", { listId: "private", sectionId: "filed" })).state;
  const first = kit.query({ state: others, limit: 3 });
  expect(first.items.map(t => t.id)).toEqual(["errand", "p1", "report"]);
  expect(ids(others, { cursor: first.nextCursor })).toEqual(["later", "draft", "outline"]);
});

it("advances tx but does not publish dirty selectors for unchanged final rows", () => {
  const state = apply(board, create("peer", { sectionId: "backlog" })).state;
  const result = apply(state, list("work"), { op: "archiveList", listId: "work", archived: false },
    section("backlog", "A"), patch("report", { title: "report", metadata: { z: "last", a: "first" } }),
    move("report", { beforeId: "peer" }), move("peer", { afterId: "report" }),
    move("peer", {}), toggle, toggle, { op: "setStatus", todoId: "report", status: "open" });
  expect(result.state).toEqual({ ...state, tx: "3" });
  expect(result.diff.changedInputs).toEqual([]);
  expect(result.diff.recomputedDependents).toEqual([]);
  expect(projectPatch({ before: state, ...result })).toEqual(fullDiff(state, result.state));
  expect(projectPatch({ before: state, ...result }).map(row => row.relation)).toEqual(["meta"]);
});

it("has explicit policies for nonempty sections, orphaning and cascade, with lossless projected deletes", () => {
  const delSection = { op: "deleteSection", sectionId: "review", policy: "move" };
  refused(() => apply(board, { ...delSection, policy: "reject" }), "NonEmptySection");
  const moved = apply(board, delSection);
  expect(ids(moved.state, { sectionId: "", listId: "work" })).toEqual(["draft", "outline"]);
  expect(projectPatch({ before: board, ...moved })).toEqual(fullDiff(board, moved.state));
  const orphan = kit.deleteTodo({ ...input(moved.state), todoId: "report", policy: "orphan" });
  expect(ids(orphan.state, { parentId: "", listId: "work" })).toEqual(["draft"]);
  expect(projectPatch({ before: moved.state, ...orphan })).toEqual(fullDiff(moved.state, orphan.state));
  const removed = kit.deleteTodo({ ...input(board), todoId: "report", policy: "cascade" });
  expect(ids(removed.state, {})).toEqual(["errand"]);
  expect(projectPatch({ before: board, ...removed })).toEqual(fullDiff(board, removed.state));
});

it("round-trips sparse rows, rejects ambiguous storage and rewrites one todo for checklist changes", () => {
  const rows = toRows(board);
  expect(fromRows([...rows].reverse())).toEqual(board);
  for (const bad of [rows.slice(1), [...rows, rows.at(-1)], [...rows, { ...rows.at(-1), relation: "other" }],
    [...rows.slice(0, -1), { ...rows.at(-1), key: '"forged"' }], [{ ...rows[0], body: "{" }]]) {
    refused(() => fromRows(bad), "CorruptHistory");
  }
  const todoId = "report", itemId = "check";
  const add = { op: "addChecklistItem", todoId, item: item(itemId) };
  const next = apply(board, add, { op: "updateChecklistItem", todoId, itemId, text: "Check figures" },
    { op: "reorderChecklistItem", todoId, itemId, index: 0 }, toggle);
  const checks = next.state.todos.find(t => t.id === todoId).checklist;
  expect(checks).toEqual([{ id: itemId, text: "Check figures", done: false }, item("proof", true)]);
  refused(() => apply(next.state, add), "DuplicateId");
  const result = kit.removeChecklistItem({ ...input(next.state), todoId, itemId });
  expect(result.state.todos.find(t => t.id === todoId).checklist).toEqual([item("proof", true)]);
  const single = apply(board, toggle);
  const dirty = projectPatch({ before: board, ...single });
  expect(dirty).toEqual(fullDiff(board, single.state));
  expect(dirty.map(({ relation, key }) => [relation, key])).toEqual([["meta", "[]"], ["todo", '"report"']]);
  expect(projectPatch({ before: board, ...apply(board, toggle, toggle) }).map(row => row.relation)).toEqual(["meta"]);
});

it("matches an array oracle for 200 consecutive drags into the same shrinking interval", () => {
  const order = Array.from({ length: 12 }, (_, n) => `task${n}`);
  let state = start(...order.map(id => create(id)));
  for (let i = 0; i < 200; i++) {
    const todoId = order.pop();
    const next = kit.reorderTodo({ ...input(state), todoId, afterId: order[0], beforeId: order[1] });
    order.splice(1, 0, todoId);
    const rows = kit.query({ state: next.state }).items;
    expect(rows.map(t => t.id)).toEqual(order);
    expect(rows.every((t, i) => !i || rows[i - 1].rank < t.rank)).toBe(true);
    const dirty = projectPatch({ before: state, ...next });
    expect(dirty).toEqual(fullDiff(state, next.state));
    expect(dirty.map(p => p.key)).toEqual(["[]", canonical(todoId)]);
    state = next.state;
  }
  expect(state.todos.some(t => t.rank.length > 30)).toBe(true);
});

it("rebalances only a saturated lane, preserving order and rejecting stale neighbor pairs", () => {
  const state = start(section("other", "B"), create("a", { rank: "Z".repeat(64) }), create("b", { rank: `${"Z".repeat(63)}a` }),
    create("c", { rank: "b" }), create("other", { sectionId: "other" }));
  const result = apply(state, move("c", { afterId: "a", beforeId: "b" }));
  expect(ids(result.state, {})).toEqual(["a", "c", "b", "other"]);
  expect(result.state.todos.every(t => t.rank.length <= 5)).toBe(true);
  expect(result.diff.changedInputs.map(c => c.element.named.key)).toEqual(["todo/a", "todo/b", "todo/c"]);
  expect(projectPatch({ before: state, ...result })).toEqual(fullDiff(state, result.state));
  refused(() => apply(result.state, move("other", { sectionId: "", afterId: "a", beforeId: "b" })), "InvalidPosition");
  refused(() => apply(state, create("dup", { rank: "b" })), "InvalidRank");
});

it("updates nullable fields explicitly, validates snapshots and gives precise deterministic refusals", () => {
  const changed = kit.updateTodo({ ...input(board), todoId: "report", patch: { title: "Review", priority: 0,
    labels: [], notes: "follow up", clear: ["dueAtMs", "recurrence", "assignee", "metadata", "externalRefs"] } });
  const report = changed.state.todos.find(t => t.id === "report");
  expect(report).toMatchObject({ title: "Review", notes: "follow up", labels: [], priority: 0 });
  expect("recurrence" in report || "dueAtMs" in report || "assignee" in report || "metadata" in report).toBe(false);
  const bad = fn => refused(fn, "InvalidRequest");
  bad(() => apply(board, patch("report", { priority: 5 })));
  bad(() => apply(board, patch("report", { dueAtMs: "01" })));
  bad(() => apply(board, patch("report", { notes: "a", clear: ["notes"] })));
  bad(() => apply(board, patch("report", { status: "done" })));
  bad(() => apply(board, create("bad", { rank: null })));
  bad(() => apply(board, create("bad", { unknown: false })));
  refused(() => apply(board, create("report")), "DuplicateId");
  refused(() => apply(board, create("tooMany", { labels: Array(33).fill("a") })),
    "LimitExceeded", { reason: "labels", observed: 33, limit: 32 });
  refused(() => apply(board, create("tooBig", { rank: "z".repeat(65) })),
    "LimitExceeded", { reason: "rankBytes", observed: 65, limit: 64 });
  refused(() => apply(board, ...Array(257).fill(toggle)), "LimitExceeded", { reason: "edits", observed: 257, limit: 256 });
  refused(() => kit.query({ state: board, limit: 501 }), "LimitExceeded", { reason: "limit", observed: 501, limit: 500 });
  refused(() => kit.validate({ state: { ...board, todos: [...board.todos].reverse() } }), "InvalidSnapshot");
  refused(() => kit.validate({ state: { ...board, engine: "other" } }), "EngineMismatch");
  refused(() => kit.apply({ ...input(board), baseTx: "0", edits: [toggle] }), "Conflict", { headTx: board.tx });
  refused(() => kit.transition({ ...input(board), target: root }), "AppendOnly");
  refused(() => kit.init({ ctx: { ...ctx, clockMs: `${max}0` } }), "InvalidContext");
  expect(() => apply(board, done("unknown"))).toThrow(TodosError);
  expect(() => apply(board, done("unknown"))).toThrow(HostError);
  refused(() => apply({ ...board, tx: "18446744073709551615" }, toggle), "Overflow");
  expect(kit.validate({ state: board })).toEqual({ tx: "1" });
  const dates = start(create("old", { dueAtMs: min }), create("new", { dueAtMs: max }));
  expect(ids(dates, { overdueAsOfMs: max })).toEqual(["old"]);
});

it("accepts 5,000 realistic todos with an exact one-row patch and enforces both raised bounds", { timeout: 30_000 }, () => {
  const state = richBoard(kit);
  expect(state.todos.length).toBe(5000);
  expect(Buffer.byteLength(canonical(state))).toBeGreaterThan(2 * 1024 * 1024);
  expect(kit.summary({ state, asOfMs: ctx.clockMs }).total).toBe(5000);
  expect(kit.tree({ state, listId: "board-00" }).nodes.length).toBeGreaterThan(200);
  const result = apply(state, { op: "toggleChecklistItem", todoId: "task-0000", itemId: "verify" });
  expect(result.diff.changedInputs.map(c => c.element.named.key)).toEqual(["todo/task-0000"]);
  expect(projectPatch({ before: state, ...result })).toEqual(fullDiff(state, result.state));
  expect(projectPatch({ before: state, ...result }).map(row => row.relation)).toEqual(["meta", "todo"]);

  const lists = [{ id: "work", name: "Work", archived: false }, { id: "z", name: "Filed", archived: false }];
  const todos = Array.from({ length: 8192 }, (_, i) => {
    const id = `t${String(i).padStart(4, "0")}`;
    return { id, listId: "work", ...(i ? { parentId: "t0000" } : {}), title: id, rank: id,
      status: "open", priority: 0, labels: [], checklist: [] };
  });
  const full = { ...root, lists, todos };
  const nodes = kit.tree({ state: full, listId: "work" }).nodes;
  expect(nodes).toHaveLength(8192);
  expect(nodes[0].subtaskTotal).toBe(8191);
  refused(() => apply(full, create("another")), "LimitExceeded", { reason: "todos", observed: 8193, limit: 8192 });
  refused(() => kit.validate({ state: { ...full, todos: [...todos, { ...todos[0], id: "z" }] } }),
    "LimitExceeded", { reason: "todos", observed: 8193, limit: 8192 });
  const moved = kit.moveTodo({ ...input(full), todoId: "t0000", listId: "z" });
  expect(moved.state.todos.every(t => t.listId === "z")).toBe(true);
  expect(moved.diff.changedInputs).toHaveLength(8192);
  expect(projectPatch({ before: full, ...moved })).toEqual(fullDiff(full, moved.state));

  const oversized = { ...full, todos: todos.slice(0, 512).map(t => ({ ...t, notes: "x".repeat(8192) })) };
  refused(() => kit.validate({ state: oversized }), "LimitExceeded", {
    reason: "snapshotBytes", observed: Buffer.byteLength(canonical(oversized)), limit: 4 * 1024 * 1024,
  });
});
