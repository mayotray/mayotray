import { HostError, loadEngine } from "@mayotray/host";
import type { EngineInfo, Tx } from "@mayotray/host";
import { check, fields, overflow, tx } from "./protocol.js";
import type { LayoutOverflow, SlidesOptions } from "./types.js";

const refusals = ["InvalidRequest", "UnsupportedVersion", "InvalidContext", "EngineMismatch", "LimitExceeded"] as const;
export type SlidesErrorCode = typeof refusals[number] | "Conflict" | "StaleRevision" | "UnboundSlot" | "ErrorValueBlocked" | "LayoutOverflow";
export type SlidesErrorDetails = { headTx?: Tx; slotKey?: string; errorCode?: string } & Partial<LayoutOverflow>;

export class SlidesError extends HostError {
  constructor(override readonly code: SlidesErrorCode, override readonly details: SlidesErrorDetails = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "SlidesError";
  }
}

export function isLayoutOverflow(error: unknown): error is SlidesError & { code: "LayoutOverflow"; details: LayoutOverflow } {
  return error instanceof SlidesError && error.code === "LayoutOverflow" && overflow(error.details);
}

export function openEngine<Kit extends string, Op extends string, Extra extends string = never>(
  { wasm }: SlidesOptions,
  kit: Kit,
  capabilities: readonly Op[],
  Refusal: new(code: SlidesErrorCode | Extra, details?: SlidesErrorDetails, options?: ErrorOptions) => HostError,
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
      case "LayoutOverflow":
        check(overflow(details) && details.availableEmu >= 0 && details.deficitEmu > 0 &&
          details.neededEmu - details.availableEmu === details.deficitEmu);
        throw new Refusal(code, details);
      case "Conflict":
        check(fields(details, "headTx") && tx(details.headTx));
        throw new Refusal(code, { headTx: details.headTx });
      case "StaleRevision":
      case "UnboundSlot":
        check(fields(details, "slotKey") && typeof details.slotKey === "string");
        throw new Refusal(code, { slotKey: details.slotKey });
      case "ErrorValueBlocked":
        check(fields(details, "slotKey", "errorCode") && typeof details.slotKey === "string" && typeof details.errorCode === "string");
        throw new Refusal(code, { slotKey: details.slotKey, errorCode: details.errorCode });
      default: {
        const known = [...refusals, ...extra].find(candidate => candidate === code);
        check(known !== undefined && fields(details));
        throw new Refusal(known);
      }
    }
  }

  return { info: () => info as EngineInfo & { kit: Kit; schema: 1 }, call };
}
