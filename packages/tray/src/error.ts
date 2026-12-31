import { HostError } from "@mayotray/host";

export class TrayError extends HostError {
  constructor(code: string, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "TrayError";
  }
}
