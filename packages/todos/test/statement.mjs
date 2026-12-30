import { canonical, compileBuild } from "@mayotray/host";
import { createTodos } from "@mayotray/todos";
import { exchange } from "./interchange.mjs";

export const ctx = { clockMs: "1706803200000", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const input = state => ({ state, baseTx: state.tx, ctx });
export const list = id => ({ op: "upsertList", list: { id, name: id } });
export const section = (id, rank) => ({ op: "upsertSection", section: { id, listId: "work", name: id, rank } });
export const create = (id, extra = {}) => ({ op: "createTodo", todo: { id, title: id, listId: "work", ...extra } });
export const done = todoId => ({ op: "setStatus", todoId, status: "done" });
export const item = (id, done = false) => ({ id, text: id, done });
export const externalRef = { kind: "note", id: "field/24" };
export const edits = [
  list("work"), list("private"), section("review", "B"), section("backlog", "A"),
  create("report", { priority: 4, assignee: "pat", dueAtMs: "1706702400000", scheduledAtMs: "1706698800000",
    recurrence: { kind: "monthly", mode: "from_due", interval: "1", remainingCount: 1 },
    sectionId: "backlog", externalRefs: [externalRef], metadata: { z: "last", a: "first" },
    labels: ["monthly"], checklist: [item("proof")] }),
  create("draft", { parentId: "report", sectionId: "review", checklist: [item("read", true)] }),
  create("outline", { parentId: "draft", sectionId: "review" }), create("errand", { listId: "private" }),
];

export function exercise(wasm) {
  const kit = createTodos({ wasm: compileBuild(wasm) });
  const state = kit.apply({ ...input(kit.init({ ctx }).state), edits }).state;
  const moved = kit.reorderTodo({ ...input(state), todoId: "draft", sectionId: "backlog", beforeId: "report" });
  const changed = kit.toggleChecklistItem({ ...input(moved.state), todoId: "report", itemId: "proof" });
  const completed = kit.apply({ ...input(changed.state), edits: [done("outline"), done("report")] });
  const restored = kit.fromRows(kit.toRows(completed.state).reverse());
  const query = kit.query({ state: restored, externalRef, status: "open" });
  if (query.items.length !== 1 || query.items[0].dueAtMs !== "1709208000000" || query.items[0].checklist[0].done) {
    throw new Error("Incorrect month-end occurrence");
  }
  const tree = kit.tree({ state: restored, listId: "work" });
  const summary = kit.summary({ state: restored, asOfMs: ctx.clockMs });
  if (tree.nodes[0].subtaskTotal !== 2 || summary.byStatus.done !== 2) throw new Error("Incorrect rollup");
  const patch = kit.projectPatch({ before: moved.state, ...changed });
  if (patch.length !== 2 || canonical(restored) !== canonical(completed.state)) throw new Error("Incorrect row projection");
  const filed = kit.moveTodo({ ...input(restored), todoId: "report", listId: "private" });
  if (filed.state.todos.find(t => t.id === "report").completedAtMs !== ctx.clockMs ||
      filed.state.todos.find(t => t.id === "outline").listId !== "private" ||
      filed.diff.changedInputs.length !== 3 || query.items[0].recurrence.anchorDay !== 31) {
    throw new Error("Incorrect subtree move or calendar anchor");
  }
  return { completed, filed, patch, query, tree, summary };
}

export async function publish(wasm) {
  const bytes = new TextEncoder().encode(canonical({ statement: exercise(wasm), interchange: exchange(wasm) }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array([...new Uint8Array(digest), ...bytes]);
}
