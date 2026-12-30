import { check } from "./interchange.js";
import { id } from "./protocol.js";
import type { Guard, Transition } from "./types.js";

const comparisons = { "<": "lt", "<=": "lte", ">": "gt", ">=": "gte" } as const;
const operators = { eq: "===", lt: "<", lte: "<=", gt: ">", gte: ">=" };
const reference = (field: string) => `_event.data[${JSON.stringify(field)}]`;

export function condition({ required = [], guards = [] }: Transition) {
  const clauses = required.map(field => `${reference(field)} !== undefined`);
  for (const guard of guards) {
    const key = reference(guard.field);
    if (guard.op !== "eq") clauses.push(`typeof ${key} === "number"`);
    const literal = JSON.stringify(guard.value.value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
    clauses.push(`${key} ${operators[guard.op]} ${literal}`);
  }
  return clauses.join(" && ");
}

export function predicates(text: string, location: string, shorthand: boolean): Pick<Transition, "guards" | "required"> {
  const guards: Guard[] = [], required: string[] = [];
  const problem = "Expected a conjunction of typed event field comparisons";
  const field = /_event\.data(?:\["([\w.-]+)"\]|\.([A-Za-z_]\w*))|([A-Za-z_]\w*)/y;
  const operator = /[ \t\r\n]*(!==|===|==|>=|<=|<|>)[ \t\r\n]*/y;
  const literal = /true|false|-?(?:0|[1-9][0-9]{0,15})|"(?:[^"\\\u0000-\u001f]|\\.){0,24576}"|'[^'\\\u0000-\u001f]{0,4096}'/y;
  const space = /[ \t\r\n]*/y;
  let at = 0;
  function take(pattern: RegExp) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    check(match, "Unsupported", location, problem);
    at = pattern.lastIndex;
    return match;
  }
  function key() {
    const [, bracket, dot, bare] = take(field);
    const name = bracket ?? dot ?? bare;
    check(id(name) && (!bare || shorthand), "Unsupported", location, problem);
    return name;
  }
  take(space);
  while (true) {
    let numeric: string | undefined;
    if (text.startsWith("typeof ", at)) {
      at += 7;
      numeric = key();
      take(/ === "number" && /y);
    }
    const name = key();
    const op = take(operator)[1]!;
    check(!numeric || (numeric === name && Object.hasOwn(comparisons, op)), "Unsupported", location, problem);
    if (op === "!==") {
      take(/undefined/y);
      required.push(name);
    } else {
      const token = take(literal)[0];
      let value: unknown;
      try {
        value = token.startsWith("'") ? token.slice(1, -1) : JSON.parse(token);
      } catch {
        check(false, "InvalidDocument", location, "Invalid string escape");
      }
      if (op === "===" || (shorthand && op === "==")) {
        if (typeof value === "boolean") guards.push({ field: name, op: "eq", value: { kind: "boolean", value } });
        else if (typeof value === "string") guards.push({ field: name, op: "eq", value: { kind: "string", value } });
        else guards.push({ field: name, op: "eq", value: { kind: "integer", value: value as number } });
      } else {
        check(typeof value === "number" && Object.hasOwn(comparisons, op), "Unsupported", location, problem);
        guards.push({ field: name, op: comparisons[op as keyof typeof comparisons], value: { kind: "integer", value } });
      }
    }
    check(guards.length <= 64 && required.length <= 64, "LimitExceeded", location, "Too many predicates");
    take(space);
    if (at === text.length) break;
    take(/&&[ \t\r\n]*/y);
  }
  return { ...(required.length ? { required } : {}), ...(guards.length ? { guards } : {}) };
}
