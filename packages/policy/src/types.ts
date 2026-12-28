import type { Tx } from "@mayotray/host";
import type { Change, Scalar } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";
export type WasmSource = WebAssembly.Module | BufferSource;
export type PolicyOptions = { wasm: WasmSource };

export type Enum = { name: string; members: readonly string[]; deprecated?: readonly string[] };
export type Attribute = {
  name: string;
  type: "i64" | "bool" | "text" | "enum_ref" | "secret_ref";
  enumName?: string;
};
export type Vocabulary = {
  principal: string;
  action: string;
  resource: string;
  enums: readonly Enum[];
  attributes: readonly Attribute[];
};
export type EnumRef = { kind: "enum_ref"; value: string };
export type SecretRef = { kind: "secret_ref"; key: string; scope: string };
export type Value = Scalar | EnumRef | SecretRef;
export type ContextEntry = { name: string; value: Value };
export type Request = {
  principal: string;
  action: string;
  resource: Value;
  context: readonly ContextEntry[];
};
export type Predicate = {
  attribute: string;
  op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte";
  value: Value;
};
export type Obligation = { kind: "approval"; role: string; quorum: number };
export type Rule = {
  id: string;
  effect: "permit" | "forbid" | "require_approval";
  priority?: number;
  principalMatch: string;
  actionMatch: string;
  resourceMatch: Value;
  when: readonly Predicate[];
  obligations?: readonly Obligation[];
};
export type Edit =
  | { op: "setVocabulary"; vocabulary: Vocabulary }
  | { op: "putRule"; rule: Rule }
  | { op: "removeRule"; id: string };

export type Snapshot = {
  engine: "mayotray.policy/1";
  schema: 1;
  tx: Tx;
  vocabulary: Omit<Vocabulary, "enums" | "attributes"> & {
    enums: readonly Required<Enum>[];
    attributes: readonly Required<Attribute>[];
  };
  rules: readonly Required<Rule>[];
};
export type PolicySelectorKey = "vocabulary" | `rule/${string}` | "decision";
export type PolicyChange = Change & { element: { named: { namespace: "mayotray.policy"; key: PolicySelectorKey } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly PolicyChange[];
  recomputedDependents: readonly PolicyChange[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Inspection = {
  tx: Tx;
  enums: readonly { name: string; members: number; deprecated: number }[];
  attributes: readonly Required<Attribute>[];
  permit: number;
  forbid: number;
  requireApproval: number;
};
export type Finding = {
  code: "InvalidVocabulary" | "UnknownEnum" | "UnknownEnumMember" | "DeprecatedEnumMember" | "UnknownAttribute"
    | "TypeMismatch" | "DuplicateRuleId" | "MissingObligations" | "InvalidObligation" | "InvalidRule" | "NonCanonical"
    | "ContradictoryPredicate" | "ShadowedPermit";
  location: string;
  detail: string;
};
export type Audit = { tx: Tx; findings: readonly Finding[] };
export type Decision = "allow" | "deny" | "require_approval";
export type Step = {
  id: string;
  principal: boolean;
  action: boolean;
  resource: boolean;
  matched: boolean;
  predicates: readonly { predicate: Predicate; actual: Value; matched: boolean }[];
};
export type Trace = {
  tx: Tx;
  decision: Decision;
  reason: "DefaultDeny" | "Permit" | "Forbid" | "RequireApproval" | "ErroredInput"
    | "UnknownEnum" | "UnknownEnumMember" | "DeprecatedEnumMember" | "UnknownAttribute" | "TypeMismatch";
  matchedForbids: readonly string[];
  matchedApprovals: readonly string[];
  matchedPermits: readonly string[];
  obligations: readonly Obligation[];
  steps: readonly Step[];
  errors: readonly ContextEntry[];
};
export type Flip = { index: number; before: Decision; after: Decision };
export type Impact = { tx: Tx; flips: readonly Flip[] };
export type Preview = { diff: MutationDiff; audit: Audit; flips: readonly Flip[] };
