import { canonical } from "@mayotray/host";
import { createTodos } from "@mayotray/todos";
import { exportTodoTxt, importTodoTxt } from "@mayotray/todos/todotxt";
import { exportVtodo, importVtodo } from "@mayotray/todos/vtodo";

const ctx = { clockMs: "1709290000123", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const input = state => ({ state, baseTx: state.tx, ctx });
const create = (id, fields) => ({ op: "createTodo", todo: { id, listId: "work", title: id, ...fields } });
const set = (todoId, status) => ({ op: "setStatus", todoId, status });
const project = state => state.todos.map(({ rank, ...todo }) => todo);
const monthEnd = "1709208000456";
const marchEnd = "1711886400456";

export function exchange(wasm) {
  const origin = createTodos({ wasm });
  const state = origin.apply({ ...input(origin.init({ ctx }).state), edits: [
    { op: "upsertList", list: { id: "work", name: "work" } },
    { op: "upsertSection", section: { id: "queue", listId: "work", name: "queue", rank: "A" } },
    create("root", { sectionId: "queue", title: "File, report; 🧭\n" + "é🧭".repeat(38) + " +tag \\ draft",
      assignee: "pat", labels: ["annual,report", "two words", "semi;colon\\", "pat", "across\nlines"], priority: 4,
      dueAtMs: monthEnd, scheduledAtMs: "1709204400123", metadata: { interchangeCreatedAtMs: "-1" },
      recurrence: { kind: "monthly", mode: "from_due", interval: "1", anchorDay: 31, anchorMonth: 1, remainingCount: 2 } }),
    create("child", { parentId: "root", dueAtMs: "1709251200000", priority: 3 }),
    create("closed", { parentId: "child", priority: 2 }),
    create("cancelled", { parentId: "root", priority: 1 }),
    create("unsorted", {}),
    set("child", "in_progress"), set("closed", "done"), set("cancelled", "cancelled"),
  ] }).state;
  return [[exportVtodo, importVtodo], [exportTodoTxt, importTodoTxt]].map(([serialize, parse]) => {
    const { text, losses } = serialize(state);
    const imported = parse(text);
    const fresh = createTodos({ wasm });
    fresh.validate({ state: imported.state });
    const restored = fresh.fork({ state: imported.state }).state;
    if (losses.length || imported.losses.length || canonical(project(state)) !== canonical(project(restored))) {
      throw new Error("Task projections differed after Wasm round trip");
    }
    const continued = fresh.setStatus({ ...input(restored), todoId: "root", status: "done" });
    const successor = continued.state.todos.find(task => task.recurringFromId === "root");
    if (successor?.dueAtMs !== marchEnd || successor?.recurrence.anchorDay !== 31 ||
        successor?.recurrence.remainingCount !== 1) throw new Error("Lost the month-end anchor after import");
    return { text, restored, successor };
  });
}
