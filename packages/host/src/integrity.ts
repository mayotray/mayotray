import { applyRequestDiagnostic } from "./diagnostics.js";

export class HostError extends Error {
  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "HostError";
    applyRequestDiagnostic(code, details);
  }
}

export function corrupt(): never {
  throw new HostError("CorruptHistory");
}

const encoder = new TextEncoder();

export async function sha256(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}
