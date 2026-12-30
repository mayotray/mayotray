const terminalCodes = new Set([
  "ErrorValueBlocked", "TypeMismatch", "UnboundSlot", "StaleRevision", "InvalidScalar",
  "InvalidTransform", "InvalidEndpoint", "IncompatibleLink", "DuplicateTarget", "CycleDetected",
]);
const transientCodes = new Set([
  "Conflict", "ResourceExhausted", "ChangesUnavailable", "EngineTrap", "DeliveryFailed",
]);

export type FailureClass = "terminal" | "transient" | "authorization";

export function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
}

export function detailsOf(error: unknown): Record<string, unknown> {
  if (error !== null && typeof error === "object" && "details" in error &&
      error.details !== null && typeof error.details === "object" && !Array.isArray(error.details)) {
    return error.details as Record<string, unknown>;
  }
  return {};
}

export function classifyFailure(code: string): FailureClass {
  if (code === "Forbidden") return "authorization";
  if (terminalCodes.has(code)) return "terminal";
  if (transientCodes.has(code)) return "transient";
  return "transient";
}

export function isTerminal(code: string) {
  return classifyFailure(code) === "terminal";
}

export function cyclePath(error: unknown): string[] {
  const path = detailsOf(error).path;
  return Array.isArray(path) ? path.filter((id): id is string => typeof id === "string" && !id.startsWith("~")) : [];
}
