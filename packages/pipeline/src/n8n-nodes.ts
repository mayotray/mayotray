import { check, field, id, integer, list, object, only, port, support, text } from "./n8n-guards.js";
import type { ObjectData } from "./n8n-guards.js";
import type { Mapping, Node, Predicate, Scalar } from "./types.js";

const base = "n8n-nodes-base.";
const versions = new Map<string, number[]>([
  ["manualTrigger", [1]], ["webhook", [2.1, 2, 2.2, 2.3]], ["respondToWebhook", [1, 1.1, 1.2, 1.3, 1.4]], ["noOp", [1]],
  ["if", [2.2, 2, 2.1, 2.3, 2.4]], ["switch", [3.2, 3, 3.1, 3.3, 3.4, 3.5]],
  ["set", [3.4, 3.3, 3.5]], ["merge", [3.2, 3, 3.1, 3.3]], ["wait", [1.1, 1, 1.2, 1.3]],
  ["httpRequest", [4.2, 4, 4.1, 4.3, 4.4, 4.5, 4.6]], ["executeWorkflow", [1.2, 1, 1.1, 1.3, 1.4]],
  ["mayotray.connector", [1]],
]);
const units = new Map([["seconds", 1000], ["minutes", 60_000], ["hours", 3_600_000], ["days", 86_400_000]]);
const ops: Record<Predicate["op"], string> = {
  eq: "equals", ne: "notEquals", lt: "lt", lte: "lte", gt: "gt", gte: "gte",
};
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const year = 31_536_000_000;

function url(target: string) {
  support(/^https?:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]*)?$/.test(target) && URL.canParse(target),
    "Only static HTTP(S) targets without credentials, query or fragment are supported");
  return target;
}

function webhook(target: string) {
  support(/^\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(target), "Unsupported webhook path");
  return target;
}

function property(value: unknown) {
  const name = field(value);
  support(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !Object.hasOwn(Object.prototype, name),
    "Only simple field names are supported");
  return name;
}

function selector(value: unknown) {
  check(typeof value === "string");
  const match = /^=\{\{\s*\$json\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(value);
  support(match, "Only a direct $json field reference is supported");
  return property(match[1]);
}

function scalar(type: unknown, value: unknown): Scalar {
  if (type === "string") return { kind: "text", value: text(value) };
  if (type === "boolean" && typeof value === "boolean") return { kind: "bool", value };
  support(type === "number" && Number.isSafeInteger(value), "Expected a string, boolean or exact integer");
  return { kind: "i64Decimal", value: String(value) };
}

function literal(value: unknown) {
  const s = only(value, "kind", "value");
  if (s.kind === "text") return { type: "string", value: text(s.value) };
  if (s.kind === "bool" && typeof s.value === "boolean") return { type: "boolean", value: s.value };
  support(s.kind === "i64Decimal" && typeof s.value === "string" &&
    Number.isSafeInteger(Number(s.value)) && String(Number(s.value)) === s.value,
    "Scalar cannot be represented exactly");
  return { type: "number", value: Number(s.value) };
}

function predicate(value: unknown, port: string): Predicate {
  const group = only(value, "options", "combinator", "conditions");
  const options = only(group.options === undefined ? {} : group.options, "caseSensitive", "leftValue", "typeValidation", "version");
  support((group.combinator === undefined || group.combinator === "and" || group.combinator === "or") &&
    (options.caseSensitive === undefined || options.caseSensitive === true) &&
    (options.typeValidation === undefined || options.typeValidation === "strict") &&
    (options.leftValue === undefined || options.leftValue === "") &&
    (options.version === undefined || options.version === 1 || options.version === 2), "Unsupported condition options");
  const conditions = list(group.conditions, 32);
  support(conditions.length === 1, "Expected one condition per branch output");
  const condition = only(conditions[0], "id", "leftValue", "operator", "rightValue");
  if (condition.id !== undefined) id(condition.id);
  const operator = only(condition.operator, "type", "operation");
  const op = (Object.keys(ops) as Predicate["op"][]).find(key => ops[key] === operator.operation);
  support(op && (operator.type === "number" || op === "eq" || op === "ne"), "Unsupported comparison");
  return { field: selector(condition.leftValue), op, value: scalar(operator.type, condition.rightValue), port };
}

function condition(value: unknown, index: number) {
  const p = only(value, "field", "op", "value", "port");
  const { type, value: rightValue } = literal(p.value);
  check(typeof p.op === "string" && Object.hasOwn(ops, p.op));
  support(type === "number" || p.op === "eq" || p.op === "ne", "Unsupported comparison");
  const operator = { type, operation: ops[p.op as Predicate["op"]] };
  const leftValue = `={{ $json.${property(p.field)} }}`;
  const conditions = {
    options: { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 2 },
    conditions: [{ id: `rule-${index}`, leftValue, operator, rightValue }], combinator: "and",
  };
  return { conditions, renameOutput: true, outputKey: port(p.port) };
}

function mapping(value: unknown): Mapping {
  const a = only(value, "id", "name", "type", "value");
  if (a.id !== undefined) id(a.id);
  const key = property(a.name);
  if (a.type === "string" && typeof a.value === "string" && a.value.startsWith("=")) {
    return { key, source: selector(a.value) };
  }
  return { key, value: scalar(a.type, a.value) };
}

function assignment(value: unknown, index: number) {
  const m = only(value, "key", "source", "value", "prefix", "suffix");
  support((m.prefix === undefined || m.prefix === "") && (m.suffix === undefined || m.suffix === ""),
    "Templates are unsupported");
  const row = { id: `assignment-${index}`, name: property(m.key) };
  if (m.source !== undefined && m.source !== "") {
    check(m.value === undefined || m.value === null);
    return { ...row, type: "string", value: `={{ $json.${property(m.source)} }}` };
  }
  support(m.value !== null && m.value !== undefined, "Blank assignments are unsupported");
  return { ...row, ...literal(m.value) };
}

function credentials(value: unknown) {
  const refs = value === undefined ? {} : object(value);
  for (const [key, ref] of Object.entries(refs)) {
    id(key);
    support(ref !== null && typeof ref === "object" && !Array.isArray(ref), "Expected a host credential reference");
    const data = ref as ObjectData;
    if (data.kind === "secret_ref") {
      only(data, "kind", "key", "scope");
      id(text(data.key));
      id(text(data.scope));
    } else {
      only(data, "id", "name");
      support(typeof data.id === "string" && data.id.length > 0 && typeof data.name === "string" && data.name.length > 0,
        "Expected a credential id and name");
    }
  }
  return refs;
}

export function decodeNode(raw: ObjectData, outgoing: boolean, inputs: number): Omit<Node, "id"> {
  support(!Object.hasOwn(raw, "pollTimes"), "Polling is host-owned");
  only(raw, "id", "name", "position", "type", "typeVersion", "parameters", "credentials", "onError",
    "retryOnFail", "maxTries", "waitBetweenTries", "alwaysOutputData", "continueOnFail", "notes", "notesInFlow",
    "disabled", "executeOnce", "webhookId");
  check(typeof raw.type === "string" && raw.type !== "");
  const type = raw.type.startsWith(base) ? raw.type.slice(base.length) : raw.type;
  const accepted = versions.get(type);
  support(accepted && raw.type === nodeType(type) &&
    (raw.typeVersion === undefined || accepted.some(v => v === raw.typeVersion)), "Unsupported node class or version");
  const refs = credentials(raw.credentials);
  const params = raw.parameters;
  switch (type) {
    case "manualTrigger":
      only(params);
      return { kind: "trigger" };
    case "noOp":
      only(params);
      return { kind: outgoing ? "fan_out" : "sink" };
    case "webhook":
    case "httpRequest": {
      const hook = type === "webhook";
      const p = hook ? only(params, "path", "httpMethod", "responseMode", "authentication", "options")
        : only(params, "url", "method", "authentication", "genericAuthType", "nodeCredentialType", "options");
      if (p.options !== undefined) only(p.options);
      if (p.authentication === "genericCredentialType" || p.authentication === "predefinedCredentialType") {
        const generic = p.authentication === "genericCredentialType";
        const slot = generic ? p.genericAuthType : p.nodeCredentialType;
        support(!hook && typeof slot === "string" && Object.hasOwn(refs, slot) &&
          (generic ? p.nodeCredentialType : p.genericAuthType) === undefined, "Expected a matching credential reference");
      } else {
        support((p.authentication === undefined || p.authentication === "none") &&
          p.genericAuthType === undefined && p.nodeCredentialType === undefined, "Authentication is host-owned");
      }
      support(p.responseMode === undefined || p.responseMode === "onReceived" || p.responseMode === "lastNode" ||
        p.responseMode === "responseNode", "Unsupported webhook response mode");
      const verb = hook ? p.httpMethod : p.method;
      const method = verb === undefined ? "GET" : text(verb);
      support(methods.includes(method), "Unsupported HTTP method");
      return hook ? { kind: "trigger", target: webhook(text(p.path)), method }
        : { kind: "action", target: url(text(p.url)), method };
    }
    case "respondToWebhook": {
      const p = only(params, "respondWith", "options");
      const options = only(p.options === undefined ? {} : p.options, "responseCode");
      if (options.responseCode !== undefined) integer(options.responseCode, 100, 599);
      support(!outgoing && (p.respondWith === undefined || p.respondWith === "firstIncomingItem" ||
        p.respondWith === "allIncomingItems" || p.respondWith === "noData"), "Unsupported webhook response");
      return { kind: "sink" };
    }
    case "mayotray.connector": {
      const p = only(params, "target", "method");
      support(p.target !== "opaque", "Reserved connector");
      return { kind: "action", target: field(p.target), method: id(text(p.method)) };
    }
    case "executeWorkflow": {
      const p = only(params, "source", "mode", "workflowId", "options");
      const options = only(p.options === undefined ? {} : p.options, "waitForSubWorkflow");
      support((p.source === undefined || p.source === "database") && (p.mode === undefined || p.mode === "once") &&
        (options.waitForSubWorkflow === undefined || options.waitForSubWorkflow === true),
        "Only synchronous calls to a stored workflow are supported");
      let key = p.workflowId;
      if (typeof key !== "string") {
        const locator = only(key, "__rl", "mode", "value");
        support(locator.__rl === true && locator.mode === "id", "A static workflow id is required");
        key = locator.value;
      }
      return { kind: "action", target: `workflow:${id(text(key))}`, method: "execute" };
    }
    case "wait": {
      const p = only(params, "resume", "amount", "unit");
      support(p.resume === undefined || p.resume === "timeInterval", "Only interval waits are supported");
      const unit = units.get(p.unit === undefined ? "hours" : text(p.unit));
      support(unit && typeof p.amount === "number", "Unsupported wait interval");
      const delayMs = Math.round(p.amount * unit);
      support(delayMs / unit === p.amount, "Sub-millisecond wait");
      return { kind: "delay", delayMs: integer(delayMs, 0, year) };
    }
    case "merge": {
      const p = only(params, "mode", "numberInputs", "options");
      if (p.options !== undefined) only(p.options);
      support(p.mode === undefined || p.mode === "append", "Only append merges are supported");
      check((p.numberInputs === undefined ? 2 : integer(p.numberInputs, 2, 128)) === Math.max(2, inputs));
      return { kind: "join", mode: "all" };
    }
    case "set": {
      const p = only(params, "mode", "assignments", "includeOtherFields", "options");
      if (p.options !== undefined) only(p.options);
      support(p.mode === undefined || p.mode === "manual", "Only manual assignments are supported");
      check(p.includeOtherFields === undefined || typeof p.includeOtherFields === "boolean");
      const mappings = list(only(p.assignments, "assignments").assignments, 32).map(mapping);
      check(new Set(mappings.map(m => m.key)).size === mappings.length);
      return { kind: "transform", mappings, keepInput: p.includeOtherFields === true };
    }
    case "if": {
      const p = only(params, "conditions", "options");
      if (p.options !== undefined) only(p.options);
      return { kind: "branch", rules: [predicate(p.conditions, "true")] };
    }
    case "switch": {
      const p = only(params, "mode", "rules", "options");
      const options = only(p.options, "fallbackOutput", "allMatchingOutputs");
      support((p.mode === undefined || p.mode === "rules") && options.fallbackOutput === "extra" &&
        (options.allMatchingOutputs === undefined || options.allMatchingOutputs === false),
        "Switch needs first-match rules and a default output");
      const rules = list(only(p.rules, "values").values, 32).map((entry, index) => {
        const rule = only(entry, "conditions", "renameOutput", "outputKey");
        check(rule.renameOutput === undefined || typeof rule.renameOutput === "boolean");
        const label = rule.outputKey === undefined ? String(index) : port(rule.outputKey);
        return predicate(rule.conditions, label);
      });
      check(rules.length > 0 && new Set([...rules.map(r => r.port), "default"]).size === rules.length + 1);
      return { kind: "branch", rules };
    }
    default: throw new Error("Unmapped node class");
  }
}

function nodeType(type: string) {
  return type.startsWith("mayotray.") ? type : base + type;
}

function spec(type: string, parameters: ObjectData = {}) {
  return { type: nodeType(type), typeVersion: versions.get(type)![0]!, parameters };
}

export function encodeNode(raw: ObjectData, outgoing: boolean, inputs: number) {
  const n = only(raw, "id", "name", "position", "kind", "target", "method", "delayMs", "mode",
    "mappings", "rules", "retry", "keepInput");
  if (n.retry !== undefined) {
    const r = only(n.retry, "maxAttempts", "backoffMs", "fallbackPort");
    support(r.maxAttempts === 1 && r.backoffMs === 0 && (r.fallbackPort === undefined || r.fallbackPort === ""),
      "Retry policies are unsupported");
  }
  const target = n.target === undefined ? "" : text(n.target);
  const method = n.method === undefined ? "" : text(n.method);
  const rules = n.rules === undefined ? [] : list(n.rules, 32);
  const mappings = n.mappings === undefined ? [] : list(n.mappings, 32);
  const delayMs = n.delayMs === undefined ? 0 : integer(n.delayMs, 0, year);
  check(n.keepInput === undefined || typeof n.keepInput === "boolean");
  support((n.kind === "trigger" || n.kind === "action" || (!target && !method)) &&
    (n.kind === "branch" || !rules.length) && (n.kind === "transform" || (!mappings.length && !n.keepInput)) &&
    (n.kind === "delay" || !delayMs) && (n.mode === undefined || n.mode === "all"), "Unsupported node behavior");
  switch (n.kind) {
    case "trigger":
      if (!target && !method) return spec("manualTrigger");
      support(methods.includes(method), "Unsupported webhook method");
      return spec("webhook", { path: webhook(target), httpMethod: method });
    case "action":
      if (target.startsWith("workflow:")) {
        support(method === "execute", "Unsupported workflow call");
        const workflowId = { __rl: true, mode: "id", value: id(target.slice(9)) };
        return spec("executeWorkflow", { source: "database", workflowId, options: { waitForSubWorkflow: true } });
      }
      if (/^https?:/i.test(target)) {
        support(methods.includes(method), "Unsupported HTTP method");
        return spec("httpRequest", { url: url(target), method });
      }
      support(target !== "opaque" && /^[\w.-]{1,96}$/.test(target) && /^[\w.-]{1,96}$/.test(method),
        "Unsupported connector or method");
      return spec("mayotray.connector", { target: field(target), method });
    case "delay": return spec("wait", { resume: "timeInterval", amount: delayMs / 1000, unit: "seconds" });
    case "join": return spec("merge", { mode: "append", numberInputs: Math.max(2, inputs) });
    case "transform": {
      const assignments = mappings.map(assignment);
      check(new Set(assignments.map(a => a.name)).size === assignments.length);
      return spec("set", { assignments: { assignments }, includeOtherFields: n.keepInput === true });
    }
    case "branch": {
      const values = rules.map(condition);
      check(values.length > 0 && new Set([...values.map(r => r.outputKey), "default"]).size === values.length + 1);
      if (values.length === 1 && values[0]!.outputKey === "true") return spec("if", { conditions: values[0]!.conditions });
      return spec("switch", { rules: { values }, options: { fallbackOutput: "extra" } });
    }
    case "fan_out":
    case "sink":
      support(outgoing === (n.kind === "fan_out"), "No-op role conflicts with outgoing edges");
      return spec("noOp");
    default: support(false, "Unsupported node kind");
  }
}
