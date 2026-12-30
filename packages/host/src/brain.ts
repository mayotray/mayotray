import { canonical, parseCanonical } from "./canonical.js";
import { resolveBuild } from "./build.js";
import type { BrainPort, Revision, Tx } from "./types.js";
import { EngineError, run } from "./wasm.js";
import { HostError } from "./integrity.js";

export { HostError };
export const windowLimit = 1_000;

const maxTx = "18446744073709551615";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function isTx(value: unknown): value is Tx {
  return typeof value === "string" && value.length > 0 && value.length <= 20 &&
    !/[^0-9]/.test(value) && (value === "0" || value[0] !== "0") &&
    (value.length < 20 || value <= maxTx);
}

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/.test(value);
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isRevision(value: unknown): value is Revision {
  return fields(value, "tx", "digest", "engine") && isTx(value.tx) && isDigest(value.digest) &&
    typeof value.engine === "string" && value.engine.length > 0 && value.engine.isWellFormed();
}

export function createWasmBrainPort(source: WebAssembly.Module | { wasm: WebAssembly.Module | BufferSource }): Required<BrainPort>;
export function createWasmBrainPort(module: WebAssembly.Module): Required<BrainPort>;
export function createWasmBrainPort(source: WebAssembly.Module | { wasm: WebAssembly.Module | BufferSource }): Required<BrainPort> {
  const module = resolveBuild(source && typeof source === "object" && "wasm" in source ? source.wasm : source);
  function call(op: string, input: object): unknown {
    if (Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new HostError("InvalidRequest");
    let request: Uint8Array;
    try {
      request = encoder.encode(canonical({ ...input, op, v: 1 }));
    } catch {
      throw new HostError("InvalidRequest");
    }
    const reply = parseCanonical(decoder.decode(run(module, request))) as
      | { ok: true; value: unknown }
      | { ok: false; code: string; details: Record<string, unknown> };
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value;
  }

  function verified(value: unknown, expected: Tx) {
    if (!fields(value, "tx") || !isTx(value.tx) || value.tx !== expected) throw new EngineError("EngineProtocol");
    return { tx: value.tx };
  }

  const optionalTx = (tx: unknown): tx is Tx | null => tx === null || isTx(tx);
  return {
    plan(input) {
      const value = call("brain.plan", input);
      if (fields(value, "action", "tx") && value.action === "reuse" && isTx(value.tx)) {
        return { action: value.action, tx: value.tx };
      }
      if (fields(value, "action", "at", "baseTx", "checkpoint", "tx") && value.action === "stage" &&
          optionalTx(value.at) && optionalTx(value.baseTx) && typeof value.checkpoint === "boolean" && isTx(value.tx)) {
        return { action: value.action, at: value.at, baseTx: value.baseTx, checkpoint: value.checkpoint, tx: value.tx };
      }
      throw new EngineError("EngineProtocol");
    },
    window(input) {
      const value = call("brain.window", input);
      if (!fields(value, "after", "through", "count") || !isTx(value.after) || !isTx(value.through) ||
          typeof value.count !== "number" || !Number.isInteger(value.count) || value.count < 0 || value.count > windowLimit ||
          value.after !== input.after || value.through !== input.through) {
        throw new EngineError("EngineProtocol");
      }
      return { after: value.after, through: value.through, count: value.count };
    },
    verify(input) {
      return verified(call("brain.verify", input), input.end.tx);
    },
    checkRead(input) {
      return verified(call("brain.checkRead", input), input.at);
    },
    verifyRetained(input) {
      return verified(call("brain.verifyRetained", input), input.end.tx);
    },
  };
}
