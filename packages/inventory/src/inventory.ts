import { EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo } from "@mayotray/host";
import { check, diff, explosion, fields, kitId, reorders, snapshot, stock } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { CheckpointOptions, Command, I64, Mutation, MutationInput, StateInput, StockKey, WasmSource } from "./types.js";

export const inventoryWasmUrl = (() => {
  try { return new URL("./wasm/inventory.wasm", import.meta.url); } catch { return undefined; }
})();
export type InventoryOptions = { wasm: WasmSource };
export type InventoryInfo = EngineInfo & { kit: "mayotray.inventory"; schema: 1 };

const capabilities = ["apply", "checkReorders", "explode", "fork", "init", "stock", "validate"] as const;
type Operation = typeof capabilities[number] | "checkpoint" | "transition";

export function createInventory({ wasm }: InventoryOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const info = engine.info;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: Operation, input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new HostError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new HostError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, "state") && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }

  function mutate(op: "apply" | "checkpoint", input: MutationInput): Mutation {
    const result = call(op, input);
    check(fields(result, "state", "diff") && snapshot(result.state) && diff(result.diff) &&
      input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
      result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
    return { state: result.state, diff: result.diff };
  }

  return {
    info: () => info as InventoryInfo,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    fork: (input: StateInput) => genesis("fork", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, "tx") && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    apply: (input: MutationInput & { edits: readonly Command[] }) => mutate("apply", input),
    checkpoint(input: MutationInput & CheckpointOptions) {
      if (!info.capabilities.includes("checkpoint")) throw new HostError("CapabilityNotInstalled");
      return mutate("checkpoint", input);
    },
    transition(input: MutationInput & { target: StateInput["state"] }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    stock(input: StateInput & StockKey) {
      const result = call("stock", input);
      check(stock(result) && result.sku === input.sku && result.location === input.location);
      return result;
    },
    explode(input: StateInput & StockKey & { units: I64 }) {
      const result = call("explode", input);
      check(explosion(result));
      return result;
    },
    checkReorders(input: StateInput) {
      const result = call("checkReorders", input);
      check(reorders(result));
      return result;
    },
  };
}

export type InventoryClient = ReturnType<typeof createInventory>;
