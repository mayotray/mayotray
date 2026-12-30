import { EngineError, HostError, loadEngine, type Ctx } from "@mayotray/host";
import { check, count, diff, fields, id, kitId, page, snapshot, summary, tree, tx } from "./protocol.js";
import { fromRows, projectPatch, toRows } from "./rows.js";
import type { Edit, Mutation, MutationInput, Query, StateInput, WasmSource } from "./types.js";

export const todosWasmUrl = (() => {
  try { return new URL("./wasm/todos.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = ["apply", "fork", "init", "query", "summary", "tree", "validate"] as const;
const simple = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "InvalidSnapshot", "InvalidId",
  "DuplicateId", "UnknownList", "UnknownSection", "UnknownTodo", "UnknownItem", "NonEmptySection", "InvalidParent",
  "InvalidRank", "InvalidPosition", "InvalidRecurrence", "Overflow", "AppendOnly",
] as const;
export type TodosErrorCode = typeof simple[number] | "Conflict" | "CycleDetected" | "LimitExceeded";
export type TodosErrorDetails = { headTx?: string; path?: readonly string[]; reason?: string; observed?: number; limit?: number };

export class TodosError extends HostError {
  constructor(override readonly code: TodosErrorCode, override readonly details: TodosErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "TodosError";
  }
}

function refusal(code: string, details: Record<string, unknown>) {
  if (code === "Conflict") check(fields(details, ["headTx"]) && tx(details.headTx));
  else if (code === "CycleDetected") {
    const { path } = details;
    check(fields(details, ["path"]) && Array.isArray(path) && path.length >= 2 && path.length <= 34 &&
      path.every(id) && path[0] === path.at(-1));
  } else if (code === "LimitExceeded") {
    check(Object.keys(details).length === 0 || fields(details, ["reason", "observed", "limit"]) &&
      typeof details.reason === "string" && count(details.observed) && count(details.limit) && details.observed > details.limit);
  } else check(simple.some(name => code === name) && fields(details, []));
  return new TodosError(code as TodosErrorCode, details);
}

export function createTodos({ wasm }: { wasm: WasmSource }) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number] | "transition", input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new TodosError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new TodosError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }

  function mutate(input: MutationInput & { edits: readonly unknown[] }): Mutation {
    const result = call("apply", input);
    check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
  }

  function command<K extends Edit["op"]>(op: K) {
    return ({ state, baseTx, ctx, ...fields }: MutationInput & Omit<Extract<Edit, { op: K }>, "op">) =>
      mutate({ state, baseTx, ctx, edits: [{ ...fields, op }] });
  }

  return {
    info: () => engine.info,
    toRows, fromRows, projectPatch,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, ["tx"]) && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate(input),
    transition(input: MutationInput & { target: StateInput["state"] }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    upsertList: command("upsertList"),
    archiveList: command("archiveList"),
    upsertSection: command("upsertSection"),
    deleteSection: command("deleteSection"),
    createTodo: command("createTodo"),
    updateTodo: command("updateTodo"),
    deleteTodo: command("deleteTodo"),
    reorderTodo: command("reorderTodo"),
    moveTodo: command("moveTodo"),
    setStatus: command("setStatus"),
    addChecklistItem: command("addChecklistItem"),
    toggleChecklistItem: command("toggleChecklistItem"),
    updateChecklistItem: command("updateChecklistItem"),
    removeChecklistItem: command("removeChecklistItem"),
    reorderChecklistItem: command("reorderChecklistItem"),
    query(input: StateInput & Query) {
      const value = call("query", input);
      check(page(value) && value.items.length <= (input.limit ?? 100));
      return value;
    },
    tree(input: StateInput & { listId: string }) {
      const value = call("tree", input);
      check(tree(value) && value.nodes.every(n => n.todo.listId === input.listId));
      return value;
    },
    summary(input: StateInput & { asOfMs: string }) {
      const value = call("summary", input);
      check(summary(value) && value.total === input.state.todos.length);
      return value;
    },
  };
}

export type TodosClient = ReturnType<typeof createTodos>;
