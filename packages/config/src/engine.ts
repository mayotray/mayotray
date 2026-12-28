import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { EngineInfo, Tx } from "@mayotray/host";
import { array, check, edit, fields, kitId, record, scalar, snapshot, text, tx } from "./protocol.js";
import type { ConfigOptions, Edit, Snapshot } from "./types.js";

const refusals = [
  "InvalidRequest", "UnsupportedVersion", "InvalidContext", "EngineMismatch", "LimitExceeded",
  "InvalidConfig", "UnknownMember", "UnsafeSecret",
] as const;
export type ConfigErrorCode = typeof refusals[number] | "Conflict";
export class ConfigError extends HostError {
  constructor(override readonly code: ConfigErrorCode, override readonly details: { headTx?: Tx } = {}) {
    super(code, details);
    this.name = "ConfigError";
  }
}

const params = {
  init: ["ctx"], validate: ["state"], fork: ["state"],
  apply: ["state", "baseTx", "ctx", "edits"], transition: ["state", "baseTx", "ctx", "target"],
  diffRevisions: ["before", "after"], inspect: ["state"], audit: ["state"], trace: ["state", "key"],
  impact: ["state", "edits"], preview: ["state", "ctx", "edits"],
  resolveEnumMember: ["state", "enumId", "member"], exportValue: ["state", "selector"],
};
type Op = keyof typeof params;

function requireInput(condition: unknown): asserts condition {
  if (!condition) throw new ConfigError("InvalidRequest");
}

const credential = /(?:\bsk[_-]|sk_(?:live|test)_|sk-proj-|rk_live_|gh[pousr]_|github_pat_|xox[baprs]-|(?:bearer|basic)\s|-----BEGIN|eyJ[\w-]+\.|:\/\/[^\s/]+@|(?:password|token|api_key)=)/i;
const accessKey = /(?:AKIA|ASIA)[A-Z0-9]{16}/;
const handle = /^[a-z][a-z0-9_-]{0,63}$/;
const sensitive = /(?:^|[._])(?:password|secret|token|api_?key|private_?key)$/i;

function guardSecrets(state: Snapshot, edits: readonly Edit[], audit: boolean) {
  const keys = new Set(state.keys.filter(key => key.type === "secret_ref").map(key => key.key));
  const rows = [...state.assignments];
  for (const change of edits) {
    if (change.op === "setKey" && change.schema.type === "secret_ref") keys.add(change.schema.key);
    if (change.op === "set") rows.push(change.assignment);
  }
  for (const { key, value } of rows) {
    if (value.kind === "secret_ref") {
      if (!handle.test(value.key) || !handle.test(value.scope)) {
        if (!audit) throw new ConfigError("UnsafeSecret");
        value.key = "";
        value.scope = "";
      }
    } else if (keys.has(key) || value.kind === "text" && sensitive.test(key)) throw new ConfigError("UnsafeSecret");
  }
}

function preflight(op: Op, input: object) {
  let data: unknown;
  try {
    const json = canonical(input);
    if (json.length > 8 * 1024 * 1024) throw new ConfigError("LimitExceeded");
    data = JSON.parse(json, (_key, value: unknown) => {
      if (text(value) && (credential.test(value) || accessKey.test(value))) throw new ConfigError("UnsafeSecret");
      return value;
    });
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("InvalidRequest");
  }
  requireInput(record(data));
  const hasFallback = op === "exportValue" && Object.hasOwn(data, "fallback");
  requireInput(fields(data, ...params[op], ...(hasFallback ? ["fallback"] : [])));
  if (hasFallback) requireInput(scalar(data.fallback));
  if ("ctx" in data) requireInput(fields(data.ctx, "clockMs", "seed", "timeZone", "tzVersion") && Object.values(data.ctx).every(text));
  const edits = "edits" in data ? data.edits : [];
  requireInput(array(edit)(edits));
  for (const name of params[op]) {
    if (["state", "before", "after", "target"].includes(name)) {
      const candidate = data[name];
      requireInput(snapshot(candidate));
      guardSecrets(candidate, edits, op === "audit");
    } else if (name !== "edits" && name !== "ctx") requireInput(text(data[name]));
  }
  return data;
}

export function openEngine({ wasm }: ConfigOptions) {
  const guest = loadEngine(wasm, { kit: kitId });
  const { info } = guest;
  check(Object.keys(params).every(name => info.capabilities.includes(name)));
  function call(op: Op, input: object): unknown {
    const reply = guest.run({ v: 1, op, ...preflight(op, input) });
    if (reply.ok) return reply.value;
    const { code, details } = reply;
    if (code === "Conflict") {
      check(fields(details, "headTx") && tx(details.headTx));
      throw new ConfigError(code, { headTx: details.headTx });
    }
    const known = refusals.find(candidate => candidate === code);
    check(known && fields(details));
    throw new ConfigError(known);
  }
  return { info: () => info as EngineInfo & { kit: typeof kitId; schema: 1 }, call };
}
