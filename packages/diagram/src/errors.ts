import { HostError } from "@mayotray/host";

export const simpleRefusals = [
  "InvalidRequest", "InvalidContext", "UnsupportedVersion", "EngineMismatch", "InvalidSnapshot", "LimitExceeded",
] as const;
export const recordRefusals = ["NotFound", "DuplicateId", "InvalidEdit", "Collision", "NoRoute", "NoSpace"] as const;
export type DiagramErrorCode = typeof simpleRefusals[number] | typeof recordRefusals[number] | "Conflict";

export class DiagramError extends HostError {
  constructor(override readonly code: DiagramErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "DiagramError";
  }
}
