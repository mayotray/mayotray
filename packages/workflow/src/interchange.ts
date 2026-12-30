import { HostError } from "@mayotray/host";
import { fields } from "./protocol.js";

export type WorkflowInterchangeOptions = { partial?: boolean };
export type WorkflowInterchangeLoss = { code: string; location: string; detail: string };
export type WorkflowInterchangeErrorCode = "InvalidOptions" | "InvalidXml" | "UnsafeXml" | "InvalidDocument" |
  "InvalidBlueprint" | "Unsupported" | "LossyConversion" | "LimitExceeded";

export class WorkflowInterchangeError extends HostError {
  declare readonly code: WorkflowInterchangeErrorCode;

  constructor(code: WorkflowInterchangeErrorCode, location: string, detail: string) {
    super(code, { location, detail });
    this.name = "WorkflowInterchangeError";
    this.message = `${code} at ${location}: ${detail}`;
  }
}

export function check(ok: unknown, code: WorkflowInterchangeErrorCode, location: string, detail: string): asserts ok {
  if (!ok) throw new WorkflowInterchangeError(code, location, detail);
}

export type Lose = (code: string, location: string, detail: string) => void;

export function convert<T>(options: WorkflowInterchangeOptions, run: (lose: Lose) => T) {
  try {
    check(fields(options, [], ["partial"]), "InvalidOptions", "options", "Expected only partial");
    const partial = Object.getOwnPropertyDescriptor(options, "partial");
    check(!partial || typeof partial.value === "boolean", "InvalidOptions", "options.partial", "Expected boolean");
    const losses: WorkflowInterchangeLoss[] = [];
    const result = run((code, location, detail) => {
      check(partial?.value === true, "LossyConversion", location, detail);
      losses.push({ code, location, detail });
    });
    return { ...result, losses };
  } catch (error) {
    if (error instanceof WorkflowInterchangeError) throw error;
    throw new WorkflowInterchangeError("InvalidBlueprint", "input", "Expected plain workflow data");
  }
}

const encoder = new TextEncoder();
export const bytes = (value: string) => encoder.encode(value).length;
