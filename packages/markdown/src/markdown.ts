import { EngineError, HostError, loadEngine, type Ctx } from "@mayotray/host";
import { ast, check, diff, extract, fields, kitId, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, MarkdownOptions, Mutation, MutationInput, ProjectionInput, Snapshot, StateInput } from "./types.js";

export const markdownWasmUrl = (() => {
  try { return new URL("./wasm/markdown.wasm", import.meta.url); } catch { return undefined; }
})();

const capabilities = [
  "apply", "ast", "extract", "fork", "init", "parse", "renderHtml", "renderMarkdown", "transition", "validate",
] as const;
const errors = [
  "InvalidRequest", "UnsupportedVersion", "EngineMismatch", "InvalidContext", "InvalidSnapshot", "Conflict",
  "LimitExceeded", "InvalidFrontmatter", "UnknownTask", "UnknownBlock", "UnknownSection", "InvalidEdit", "Overflow",
] as const;
export type MarkdownErrorCode = typeof errors[number];
export class MarkdownError extends HostError {
  constructor(override readonly code: MarkdownErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "MarkdownError";
  }
}

function projection(input: ProjectionInput) {
  if (typeof input === "string") return { source: input };
  if (!input || Object.hasOwn(input, "source") === Object.hasOwn(input, "state")) throw new MarkdownError("InvalidRequest");
  if (fields(input, ["source", "frontmatter", "blocks"])) return Object.defineProperty({}, "source", Object.getOwnPropertyDescriptor(input, "source")!);
  return input;
}

export function createMarkdown({ wasm }: MarkdownOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  check(capabilities.every(op => engine.info.capabilities.includes(op)));

  function call(op: typeof capabilities[number], input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new MarkdownError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new MarkdownError("InvalidRequest", {}, { cause });
    }
    if (reply.ok) return reply.value;
    const code = errors.find(code => code === reply.code);
    check(code);
    throw new MarkdownError(code, reply.details);
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const value = call(op, input);
    check(fields(value, ["state"]) && snapshot(value.state) && value.state.tx === "0");
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput & ({ edits: readonly Edit[] } | { target: Snapshot })): Mutation {
    const value = call(op, input);
    check(fields(value, ["state", "diff"]) && snapshot(value.state) && diff(value.diff) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      BigInt(value.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: value.state, diff: value.diff };
  }

  function parse(op: "parse" | "ast", input: ProjectionInput) {
    const value = call(op, projection(input));
    check(ast(value));
    return value;
  }
  function render(op: "renderHtml" | "renderMarkdown", input: ProjectionInput) {
    const value = call(op, projection(input));
    check(typeof value === "string");
    return value;
  }

  return {
    info: () => engine.info,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const value = call("validate", input);
      check(fields(value, ["tx"]) && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply: (input: MutationInput & { edits: readonly Edit[] }) => mutate("apply", input),
    transition: (input: MutationInput & { target: Snapshot }) => mutate("transition", input),
    parse: (input: ProjectionInput) => parse("parse", input),
    ast: (input: ProjectionInput) => parse("ast", input),
    extract(input: ProjectionInput) {
      const value = call("extract", projection(input));
      check(extract(value));
      return value;
    },
    renderHtml: (input: ProjectionInput) => render("renderHtml", input),
    renderMarkdown: (input: ProjectionInput) => render("renderMarkdown", input),
  };
}

export type MarkdownClient = ReturnType<typeof createMarkdown>;
