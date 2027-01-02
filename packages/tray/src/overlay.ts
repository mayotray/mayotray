import { canonical, type CommitPin, type Finding, type Revision } from "@mayotray/host";
import type { DeliveryAction, LinkPolicy, LinkSpec, Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { own, same } from "./evidence.js";
import { mergePolicy, type DeliveryPolicy } from "./policies.js";
import type { TargetHints } from "./values.js";

export const mappingVersion = "mayotray.tray/1";

export type BindingPolicy = {
  policy: LinkPolicy;
  policyVersion: string;
};

export type PolicyResult = {
  schema: 1;
  policyVersion: string;
  mappingVersion: string;
  generation: string;
  action: DeliveryAction;
  good: boolean;
  sourcePin: CommitPin;
  source: Scalar;
  sourceHints: TargetHints;
  output?: Scalar;
  failure?: "InvalidTransform";
  targetHints: TargetHints;
  findings: Finding[];
};

export type LastGood = {
  sourcePin: CommitPin;
  targetPin: CommitPin;
  scalar: Scalar;
  hints: TargetHints;
  findings: Finding[];
};

/** The values whose mapping a decision checked. */
export type Mapped = Pick<PolicyResult, "source" | "sourceHints" | "output" | "targetHints">;

/** The last delivered mapping and its pins. While a later decision withholds the link, `applied` keeps them. */
export type Applied = Mapped & { sourcePin: CommitPin; targetPin: CommitPin; good?: true };

export type DeliveryDecision = PolicyResult & {
  targetPin: CommitPin;
  checkedAt?: { sourcePin: CommitPin; targetPin: CommitPin };
  applied?: Applied;
  observedBadRev?: Revision;
  lastGood?: LastGood;
};

export type TrayOverlay = {
  schema: 2;
  defaults: DeliveryPolicy;
  documents: Record<string, DeliveryPolicy>;
  bindings: Record<string, BindingPolicy>;
  decisions: Record<string, DeliveryDecision>;
  findings: Finding[];
};

export const emptyOverlay = (): TrayOverlay => ({
  schema: 2, defaults: mergePolicy(), documents: {}, bindings: {}, decisions: {}, findings: [],
});

export function overlayOf(value: unknown): TrayOverlay {
  const row = value as Partial<TrayOverlay> | null;
  if (row?.schema !== 2 || !row.defaults || !row.documents || !row.bindings || !Array.isArray(row.findings)) {
    throw new TrayError("UnsupportedCoordinatorSchema");
  }
  return {
    schema: 2, defaults: mergePolicy(row.defaults), documents: { ...row.documents },
    bindings: { ...row.bindings }, decisions: { ...row.decisions }, findings: row.findings,
  };
}

const documentKey = (doc: string) => `doc:${encodeURIComponent(doc)}`;

export function documentPolicy(overlay: TrayOverlay, doc: string) {
  return mergePolicy(overlay.defaults, overlay.documents[documentKey(doc)]);
}

export function withDocumentPolicy(overlay: TrayOverlay, doc: string, policy: DeliveryPolicy | undefined): TrayOverlay {
  if (!policy) return overlay;
  return { ...overlay, documents: { ...overlay.documents, [documentKey(doc)]: policy } };
}

export function bindingFor(spec: LinkSpec, policy: LinkPolicy): BindingPolicy {
  return { policy, policyVersion: canonical({ mappingVersion, policy, spec }) };
}

export function bindingOf(overlay: TrayOverlay, spec: LinkSpec) {
  const binding = overlay.bindings[spec.id];
  if (!Object.hasOwn(overlay.bindings, spec.id) || !binding?.policy ||
      binding.policyVersion !== bindingFor(spec, binding.policy).policyVersion) {
    throw new TrayError("ExpectationUnchecked");
  }
  return binding;
}

export function decisionOf(overlay: TrayOverlay, id: string) {
  return Object.hasOwn(overlay.decisions, id) ? overlay.decisions[id] : undefined;
}

export function appliedOf(decision: DeliveryDecision | undefined): Applied | undefined {
  if (decision?.action !== "pass") return decision?.applied;
  const { source, sourceHints, output, targetHints, sourcePin, targetPin } = decision;
  return { source, sourceHints, ...(output && { output }), targetHints, sourcePin, targetPin,
    ...((decision.good || decision.lastGood) && { good: true }) };
}

/** Whether a withheld link has no verified value to keep, so its revision is a `PolicyBlocked` failure. */
export function unavailable(decision: DeliveryDecision | undefined): boolean {
  return decision?.action === "block" || (decision?.action === "hold" && !decision.lastGood);
}

/** Compares stored findings, which end in this link's own hop, with a new evaluation that has not recorded it yet. */
export function sameDecision(stored: DeliveryDecision, result: PolicyResult): boolean {
  return stored.action === result.action && stored.good === result.good && stored.failure === result.failure &&
    stored.findings.length === result.findings.length && stored.findings.every((item, index) => {
      const { origin: _, via = [], ...local } = item;
      const { origin: _origin, via: inherited = [], ...next } = result.findings[index]!;
      return same(via.slice(0, -1), inherited) && same(local, next);
    });
}

/** `sourcePin` names the delivered source revision when a passing decision is renewed later without another write. */
export function finalize(overlay: TrayOverlay, linkId: string, result: PolicyResult, targetPin: CommitPin,
  sourceRev: Revision, sourcePin: CommitPin = result.sourcePin, checkedAt?: DeliveryDecision["checkedAt"]): TrayOverlay {
  const { generation, action } = result;
  const hop = { linkId, generation, sourcePin: result.sourcePin, targetPin };
  const findings = own(result.findings.map(item => ({
    ...item, origin: { ...item.origin, tx: targetPin.tx }, via: [...item.via ?? [], hop],
  })));
  const previous = decisionOf(overlay, linkId);
  const prior = previous?.lastGood;
  const unwritten = !!prior && canonical([prior.sourcePin, prior.targetPin]) === canonical([sourcePin, targetPin]);
  const lastGood = result.good && result.output ? { scalar: result.output, hints: result.targetHints, sourcePin, targetPin, findings }
    : action === "pass" && !unwritten ? undefined : prior;
  const applied = action === "pass" ? undefined : appliedOf(previous);
  const decision: DeliveryDecision = {
    ...result, sourcePin, targetPin, findings, ...(lastGood && { lastGood }), ...(applied && { applied }), ...(checkedAt && { checkedAt }),
    ...(action === "hold" && { observedBadRev: sourceRev }),
  };
  return { ...overlay, decisions: { ...overlay.decisions, [linkId]: decision } };
}

export function pruneOverlay(overlay: TrayOverlay, live: ReadonlySet<string>): TrayOverlay {
  const pick = <T>(record: Record<string, T>) =>
    Object.fromEntries(Object.entries(record).filter(([id]) => live.has(id)));
  return { ...overlay, bindings: pick(overlay.bindings), decisions: pick(overlay.decisions) };
}
