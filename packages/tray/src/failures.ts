const terminalCodes = new Set([
  "ErrorValueBlocked", "TypeMismatch", "UnboundSlot", "StaleRevision", "InvalidScalar",
  "InvalidTransform", "InvalidEndpoint", "IncompatibleLink", "DuplicateTarget", "CycleDetected",
  "InvalidRequest", "RequestMismatch", "InvalidEdit", "IncompleteDependencies", "UncertainDependency",
  "LimitExceeded", "FormulaNestingExceeded", "CapabilityNotInstalled", "LayoutOverflow", "ProposalRequired",
  "PolicyBlocked", "EditRefused", "ProvenanceLimit",
]);

export type FailureClass = "terminal" | "transient" | "authorization";

export function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
}

export function failureCode(error: unknown): string {
  return codeOf(error)?.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 512) || "DeliveryFailed";
}

export function classifyFailure(code: string): FailureClass {
  if (code === "Forbidden") return "authorization";
  if (terminalCodes.has(code)) return "terminal";
  return "transient";
}
