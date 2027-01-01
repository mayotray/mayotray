import { canonical, isFindingsReport, type Ctx, type Revision } from "@mayotray/host";
import type { DeliveryAction, LinkClient, LinkPolicy, ValueExpectation as ExactExpectation } from "@mayotray/link";
import { TrayError } from "./error.js";
import type { OpenedEngine } from "./types.js";

export type { DeliveryAction };
export type LinkActions = { onError?: DeliveryAction; onWarning?: DeliveryAction };
export type DeliveryPolicy = LinkActions & { refuseOnError?: boolean | "delta" | "clean" };
export type ValueExpectation = Omit<ExactExpectation, "min" | "max"> & {
  min?: number | string;
  max?: number | string;
};
export type PolicyOptions = { policy?: LinkActions; expect?: ValueExpectation; expectOutput?: ValueExpectation };

export const defaultDeliveryPolicy = Object.freeze({
  onError: "pass", onWarning: "pass", refuseOnError: false,
} satisfies DeliveryPolicy);

function invalid(): never {
  throw new TrayError("InvalidRequest", { field: "policy" });
}

function fields(value: object, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Object.entries(value).some(([key, item]) => !allowed.includes(key) || item === undefined)) invalid();
}

export function mergePolicy(...layers: Array<DeliveryPolicy | undefined>): Required<DeliveryPolicy> {
  const policy: Required<DeliveryPolicy> = { ...defaultDeliveryPolicy };
  for (const layer of layers) {
    if (layer === undefined) continue;
    fields(layer, ["onError", "onWarning", "refuseOnError"]);
    if (layer.refuseOnError !== undefined && ![true, false, "clean", "delta"].includes(layer.refuseOnError)) invalid();
    for (const action of [layer.onError, layer.onWarning]) {
      if (action !== undefined && !["pass", "hold", "block"].includes(action)) invalid();
    }
    Object.assign(policy, layer);
  }
  return policy;
}

function decimal(value: number | string): string {
  if (typeof value === "string") return value;
  if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) invalid();
  return String(value);
}

function exact(input: ValueExpectation): ExactExpectation {
  fields(input, ["type", "required", "min", "max"]);
  const { min, max, ...rest } = input;
  return {
    ...rest,
    ...(min === undefined ? {} : { min: decimal(min) }),
    ...(max === undefined ? {} : { max: decimal(max) }),
  };
}

export function linkPolicy(link: LinkClient, defaults: DeliveryPolicy, options: PolicyOptions): LinkPolicy {
  if (options.policy !== undefined) fields(options.policy, ["onError", "onWarning"]);
  const { onError, onWarning } = mergePolicy(defaults, options.policy);
  const policy = {
    onError, onWarning,
    ...(options.expect === undefined ? {} : { expect: exact(options.expect) }),
    ...(options.expectOutput === undefined ? {} : { expectOutput: exact(options.expectOutput) }),
  };
  canonical(policy);
  return link.validatePolicy(policy);
}

export async function guardEdits(engine: OpenedEngine, head: Revision, edits: readonly unknown[], ctx: Ctx,
  mode: DeliveryPolicy["refuseOnError"]) {
  if (!mode || engine.kind !== "sheet") return;
  if (!engine.previewEdits) throw new TrayError("AuditUnavailable");
  const { base, candidate, standing = [] } = await engine.previewEdits(head, edits, ctx);
  if (!isFindingsReport(candidate, "mayotray.sheet") || candidate.coverage.kind !== "complete") {
    throw new TrayError("AuditIncomplete");
  }
  const audited = isFindingsReport(base, "mayotray.sheet");
  const prior = new Set(standing);
  if (audited) for (const item of base.findings) if (item.severity === "error") prior.add(item.causeKey);
  const comparable = audited && base.coverage.kind === "complete";
  const errors = candidate.findings.filter(f => f.severity === "error" &&
    (mode === "clean" || (!prior.has(f.causeKey) && (comparable || f.code !== "Cycle"))));
  if (errors.length) throw new TrayError("EditRefused", { findings: errors.map(({ code, causeKey }) => ({ code, causeKey })) });
}
