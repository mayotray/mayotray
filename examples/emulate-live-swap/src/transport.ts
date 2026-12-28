import { createHash } from "node:crypto";
import type { Field, Request as EmulateRequest, SecretRef } from "@mayotray/emulate";
import { canonical } from "@mayotray/host";

const credential: SecretRef = { kind: "secret_ref", key: "payments", scope: "stripe:write" };
export const origin = "https://stripe.example.invalid";
const paths = {
  create: "/v1/payment_intents",
  confirm: "/v1/payment_intents/inv1/confirm",
  refund: "/v1/refunds",
};
type Operation = keyof typeof paths;
export type Call = Pick<EmulateRequest, "service" | "method" | "path"> & {
  operation: Operation; authorization: SecretRef; body: Field[];
};
export type PaymentEvent = { id: string; type: "invoice.paid" | "charge.refunded"; payload: Call["body"] };
export type Observation = { status: number; event: PaymentEvent | null };
export interface Transport {
  dispatch(call: Call): Promise<Observation>;
}

export function order(amount: string): Call[] {
  const id = { key: "id", value: { kind: "text", value: "inv1" } } as const;
  const call = (operation: Operation, body: Call["body"]): Call => ({
    service: "stripe", operation, method: "POST", path: paths[operation], authorization: { ...credential }, body,
  });
  return [
    call("create", [id, { key: "amount", value: { kind: "i64Decimal", value: amount } },
      { key: "currency", value: { kind: "text", value: "USD" } }]),
    call("confirm", []),
    call("refund", [id]),
  ];
}

export async function checkout(transport: Transport, amount: string) {
  const calls = order(amount);
  const results: Observation[] = [];
  for (const call of calls) {
    const result = await transport.dispatch(call);
    if (result.status < 200 || result.status >= 300) throw new Error("Payment rejected");
    const { event } = result;
    if (call.operation === "create" && event !== null ||
      call.operation === "confirm" && event?.type !== "invoice.paid" ||
      call.operation === "refund" && event?.type !== "charge.refunded" ||
      event && canonical(event.payload) !== canonical(calls[0]!.body)) {
      throw new Error("Unexpected payment event");
    }
    results.push(result);
  }
  return results;
}

const validAmount = (value: string) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;

export function project(status: number, event: unknown): Observation {
  if (event === null) return { status, event };
  if (!event || typeof event !== "object" || !("id" in event) || typeof event.id !== "string" ||
    !/^evt_[0-9]+$/.test(event.id) || !("type" in event) ||
    (event.type !== "invoice.paid" && event.type !== "charge.refunded") ||
    !("payload" in event) || !Array.isArray(event.payload)) throw new Error("Invalid event");
  const fields: unknown[] = event.payload;
  function read(key: string, kind: string): string {
    const matches = fields.filter(field => field && typeof field === "object" && "key" in field && field.key === key);
    const field = matches[0];
    if (matches.length === 1 && field && typeof field === "object" && "value" in field) {
      const scalar = field.value;
      if (scalar && typeof scalar === "object" && "kind" in scalar && scalar.kind === kind &&
        "value" in scalar && typeof scalar.value === "string") return scalar.value;
    }
    throw new Error("Invalid scalar");
  }
  if (read("id", "text") !== "inv1") throw new Error("Invalid invoice");
  const payload: Call["body"] = [{ key: "id", value: { kind: "text", value: "inv1" } }];
  const amount = read("amount", "i64Decimal");
  if (!validAmount(amount) || read("currency", "text") !== "USD") throw new Error("Invalid payment");
  payload.push({ key: "amount", value: { kind: "i64Decimal", value: amount } },
    { key: "currency", value: { kind: "text", value: "USD" } });
  return { status, event: { id: event.id, type: event.type, payload } };
}

export type Fetch = (request: Request) => Promise<Response>;
export type Cassette = { fingerprint: string; observation: Observation }[];
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const fingerprint = (contract: string, call: Call) => digest({ contract, origin, call });

export function live(options: {
  endpoint: string; resolve(ref: SecretRef): string; fetch: Fetch; contract: string; cassette: Cassette;
}): Transport {
  return {
    async dispatch(input) {
      const call = structuredClone(input);
      const amount = call.body.find(field => field.key === "amount")?.value;
      const minor = amount?.kind === "i64Decimal" ? amount.value : "";
      const expected = order(minor).find(entry => entry.operation === call.operation);
      if (options.endpoint !== origin || !expected || canonical(call) !== canonical(expected) ||
        (call.operation === "create" && !validAmount(minor))) {
        throw new Error("Egress denied");
      }
      const key = fingerprint(options.contract, call);
      try {
        const token = options.resolve(call.authorization);
        if (!token) throw new Error();
        const response = await options.fetch(new Request(origin + call.path, {
          method: call.method, redirect: "error", credentials: "omit",
          headers: { authorization: `Bearer ${token}`, "idempotency-key": call.operation, "content-type": "application/json" },
          body: canonical(call.body),
        }));
        if (!response.ok || response.redirected) throw new Error();
        const body: unknown = await response.json();
        if (!body || typeof body !== "object" || !("event" in body)) throw new Error();
        const observation = project(response.status, body.event);
        if (canonical(observation).includes(token)) throw new Error();
        options.cassette.push({ fingerprint: key, observation: structuredClone(observation) });
        return observation;
      } catch {
        throw new Error("Live request refused");
      }
    },
  };
}

export function replay(contract: string, cassette: Cassette, trustedDigest: string): Transport {
  const frozen = structuredClone(cassette);
  if (digest(frozen) !== trustedDigest) throw new Error("Cassette digest mismatch");
  return {
    async dispatch(call) {
      const key = fingerprint(contract, call);
      const matches = frozen.filter(entry => entry.fingerprint === key);
      if (matches.length !== 1) throw new Error("No unique recording");
      return structuredClone(matches[0]!.observation);
    },
  };
}
