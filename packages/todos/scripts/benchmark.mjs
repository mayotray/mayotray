import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";
import { create, ctx, input, item, list } from "../test/statement.mjs";

const bytes = loadTodosWasm();
const module = await WebAssembly.compile(bytes);
const kit = createTodos({ wasm: module });
const lists = Array.from({ length: 8 }, (_, i) => list(`board-${i}`));
let { state } = kit.apply({ ...input(kit.init({ ctx }).state), edits: lists });
for (let i = 0; i < 2000; i += 200) {
  const edits = Array.from({ length: 200 }, (_, j) => {
    const n = i + j;
    return create(`task-${n}`, { listId: `board-${n % 8}`, title: `Follow up ${n}`, priority: n % 5,
      assignee: `team-${n % 13}`, checklist: [item("verify")], labels: [`label-${n % 7}`], dueAtMs: String(n) });
  });
  state = kit.apply({ ...input(state), edits }).state;
}
assert.equal(state.todos.length, 2000);
const filter = { listId: "board-3", overdueAsOfMs: "1500", limit: 50 };
const query = kit.query({ state, ...filter });
assert.deepEqual(query.items.map(t => t.id), Array.from({ length: 50 }, (_, n) => `task-${n * 8 + 3}`));
const edits = [{ op: "reorderTodo", todoId: "task-1995", beforeId: "task-3" }];
const moved = kit.apply({ ...input(state), edits });
assert.equal(kit.query({ state: moved.state, listId: "board-3" }).items[0].id, "task-1995");
assert.equal(kit.projectPatch({ before: state, ...moved }).length, 2);

for (const [frame, value] of [
  [{ v: 1, op: "query", state, ...filter }, query],
  [{ v: 1, op: "apply", ...input(state), edits }, moved],
]) {
  const request = Buffer.from(canonical(frame));
  const expected = Buffer.from(canonical({ ok: true, v: 1, value }));
  const { exports: guest } = await WebAssembly.instantiate(module);
  guest.__wasm_call_ctors();
  const { memory, blood_alloc, blood_free, mayotray_run } = guest;
  const initialBytes = memory.buffer.byteLength;
  const src = blood_alloc(request.length, 16);
  const dst = blood_alloc(expected.length, 16);
  new Uint8Array(memory.buffer, src, request.length).set(request);
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const start = process.hrtime.bigint();
    const n = mayotray_run(src, request.length, dst, expected.length);
    const elapsed = process.hrtime.bigint() - start;
    assert.equal(n, expected.length);
    assert.ok(Buffer.from(memory.buffer, dst, n).equals(expected));
    if (i >= 10) samples.push(Number(elapsed));
  }
  samples.sort((a, b) => a - b);
  blood_free(src, request.length);
  blood_free(dst, expected.length);
  console.log({ operation: frame.op === "apply" ? "reorderTodo" : "query", todos: state.todos.length,
    lists: lists.length, samples: samples.length, p50Ns: samples[15], initialBytes, highWaterBytes: memory.buffer.byteLength,
    inputBytes: request.length, outputBytes: expected.length, wasmBytes: bytes.length });
}
