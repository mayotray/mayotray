import { createTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createTodos({ wasm: loadTodosWasm() });
const { state } = kit.apply({ ...kit.init({ ctx }), ctx, baseTx: "0", edits: durableFixtures.todos.edits() });
const source = { kind: "snapshot", snapshot: state };
const fixture = (fields, project) => () => {
  const input = { source, limit: 2, skip: 0, ...fields };
  return [{ input, output: project(input) }];
};
function page(items, { skip, limit }) {
  const rows = items.slice(skip, skip + limit);
  return { tx: state.tx, rows, total: items.length, omitted: items.length - rows.length };
}
function audit(state) {
  kit.validate({ state });
  return { tx: state.tx, clean: true };
}
function tree(todoId) {
  const { listId } = state.todos.find(todo => todo.id === todoId);
  return kit.tree({ state, listId }).nodes;
}

export const fixtures = {
  "mayotray.todos.inspect": fixture({}, input => page(state.todos.map(({ id, listId, title, status }) =>
    ({ id, listId, title, status })), input)),
  "mayotray.todos.audit": fixture({}, () => audit(state)),
  "mayotray.todos.trace": fixture({ todoId: "draft" }, input => {
    const nodes = new Map(tree(input.todoId).map(node => [node.todo.id, node]));
    const path = [];
    for (let node = nodes.get(input.todoId); node; node = nodes.get(node.todo.parentId)) path.push(node);
    return page(path.reverse(), input);
  }),
  "mayotray.todos.impact": fixture({ todoId: "report" }, input => {
    const descendants = new Set([input.todoId]);
    const rows = tree(input.todoId).filter(({ todo }) => {
      if (!descendants.has(todo.parentId)) return false;
      descendants.add(todo.id);
      return true;
    });
    return page(rows, input);
  }),
  "mayotray.todos.preview": fixture({ ctx, edits: [{ op: "setStatus", todoId: "draft", status: "done" }] }, input => {
    const next = kit.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: input.edits });
    return { diff: next.diff, audit: audit(next.state) };
  }),
  "mayotray.todos.query": () => {
    const filter = { listId: "inbox", status: "open", limit: 1 };
    const input = { source, skip: 0, ...filter };
    const output = kit.query({ state, ...filter });
    const cursor = output.nextCursor;
    return [{ input, output }, { input: { ...input, cursor }, output: kit.query({ state, ...filter, cursor }) }];
  },
  "mayotray.todos.tree": fixture({ listId: "inbox" }, input => {
    const { nodes } = kit.tree({ state, listId: input.listId });
    return { nodes: page(nodes, input).rows };
  }),
  "mayotray.todos.summary": fixture({ asOfMs: "11" }, input => kit.summary({ state, asOfMs: input.asOfMs })),
};
