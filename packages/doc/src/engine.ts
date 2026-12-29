import { HostError, loadEngine } from "@mayotray/host";
import type { EngineInfo, Tx } from "@mayotray/host";
import { check, fields, location, tx } from "./protocol.js";
import type { SlotLocation, WasmSource } from "./types.js";

export type DocOptions = { wasm: WasmSource };
const plainRefusals = ["InvalidRequest", "UnsupportedVersion", "InvalidContext", "EngineMismatch", "LimitExceeded", "ProposalRequired"] as const;
export type DocErrorCode = typeof plainRefusals[number] |
  "Conflict" | "RangeConflict" | "StaleRevision" | "ErrorValueBlocked" | "UnboundSlot" | "TypeMismatch";
export type DocErrorDetails = {
  blockId?: string;
  errorCode?: string;
  headTx?: Tx;
  location?: SlotLocation;
  slotKey?: string;
};

export class DocError extends HostError {
  constructor(override readonly code: DocErrorCode, override readonly details: DocErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "DocError";
  }
}

export type RangeConflict = DocError & { code: "RangeConflict"; details: { blockId: string } };

export function isRangeConflict(error: unknown): error is RangeConflict {
  return error instanceof DocError && error.code === "RangeConflict" && typeof error.details.blockId === "string";
}

export function openEngine<Kit extends string, Op extends string, Extra extends string = never>(
  { wasm }: DocOptions,
  kit: Kit,
  capabilities: readonly Op[],
  Refusal: new(code: DocErrorCode | Extra, details?: DocErrorDetails, options?: ErrorOptions) => HostError,
  extra: readonly Extra[] = [],
) {
  const engine = loadEngine(wasm, { kit: kit });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: Op, input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new Refusal("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof TypeError) throw new Refusal("InvalidRequest", {}, { cause });
      throw cause;
    }
    if (reply.ok) return reply.value;
    const { code, details } = reply;
    switch (code) {
      case "RangeConflict":
        check(fields(details, "blockId") && typeof details.blockId === "string");
        throw new Refusal(code, { blockId: details.blockId });
      case "Conflict":
        check(fields(details, "headTx") && tx(details.headTx));
        throw new Refusal(code, { headTx: details.headTx });
      case "StaleRevision":
        check(fields(details, "slotKey") && typeof details.slotKey === "string");
        throw new Refusal(code, { slotKey: details.slotKey });
      case "ErrorValueBlocked":
        check(fields(details, "location", "errorCode") && location(details.location) && typeof details.errorCode === "string");
        throw new Refusal(code, { location: details.location, errorCode: details.errorCode });
      case "UnboundSlot":
      case "TypeMismatch":
        check(fields(details, "location") && location(details.location));
        throw new Refusal(code, { location: details.location });
      default: {
        const known = [...plainRefusals, ...extra].find(candidate => candidate === code);
        check(known !== undefined && fields(details));
        throw new Refusal(known);
      }
    }
  }

  return { info: () => info as EngineInfo & { kit: Kit; schema: 1 }, call };
}
