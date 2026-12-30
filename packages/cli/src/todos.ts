import { createTodos, todosWasmUrl, type Edit, type Snapshot } from "@mayotray/todos";
import { importVtodo } from "@mayotray/todos/vtodo";
import { contextAt, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report } from "./contract.js";

function todoRows(state: Snapshot) {
  return state.todos.map(({ id, listId, title, status }) => ({ id, listId, title, status }));
}

export function vtodo(text: string, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "audit", "ICS supports inspect and audit only");
  const { state, losses } = importVtodo(text, { partial: !!args.partial });
  return { summary: "todos · VTODO import", digest: digest(state), losses,
    counts: { lists: state.lists.length, sections: state.sections.length, todos: state.todos.length },
    ...(args.verb === "inspect" && { items: todoRows(state) }) };
}

export function todos(state: Snapshot, args: Options): Report {
  const kit = createTodos({ wasm: wasm(todosWasmUrl) });
  function audit(current: Snapshot) {
    kit.validate({ state: current });
    const counts = { lists: current.lists.length, sections: current.sections.length, todos: current.todos.length,
      done: current.todos.filter(todo => todo.status === "done").length };
    return { summary: `todos · tx ${current.tx}`, digest: digest(current), counts };
  }
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const base = audit(state);
  if (args.verb === "audit") return base;
  if (args.verb === "inspect") return { ...base, items: todoRows(state) };
  const todo = state.todos.find(item => item.id === args.target);
  requireDomain(todo, "Unknown todo");
  const { nodes } = kit.tree({ state, listId: todo.listId });
  const index = nodes.findIndex(node => node.todo.id === todo.id);
  const target = nodes[index];
  requireDomain(target, "Unknown todo");
  if (args.verb === "trace") {
    const path = [target];
    for (let i = index - 1; i >= 0; i--) {
      const node = nodes[i]!;
      if (node.todo.id === path.at(-1)!.todo.parentId) path.push(node);
    }
    return { ...base, items: path.reverse() };
  }
  let end = index + 1;
  while (end < nodes.length && nodes[end]!.depth > target.depth) end++;
  return { ...base, items: nodes.slice(index + 1, end) };
}
