import {
  canonical, HostError, isCommitPin, parseCanonical, type BrainPort, type CommitPin, type Doc, type Revision, type Tx,
} from "@mayotray/host";
import { corrupt, engine, isKey, isTx, text } from "./log.js";
import type { SelectionKey, SelectionLog, SelectionPin, SelectionRule, SelectionVersion } from "./types.js";

const encoder = new TextEncoder();
export const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isRevision(value: unknown): value is Revision {
  return fields(value, "tx", "engine", "digest") && isTx(value.tx) && text(value.engine, 512) &&
    typeof value.digest === "string" && value.digest.length === 64 && !/[^a-f0-9]/.test(value.digest);
}

export function keyOf(input: SelectionKey): SelectionKey {
  if (!isKey(input)) throw new HostError("InvalidSelection");
  return { doc: input.doc, name: input.name };
}

export function ruleOf<Ref>(input: SelectionRule<Ref>): SelectionRule<Ref> {
  try {
    const rule = parseCanonical(canonical(input), 128 * 1024) as SelectionRule<Ref>;
    if (!isKey(rule) || !fields(rule, "doc", "name", "inputs", "block") ||
        !fields(rule.block, "runtime", "source") || !text(rule.block.runtime, 128) ||
        typeof rule.block.source !== "string" || rule.block.source.length > 32768 ||
        !Array.isArray(rule.inputs) || !rule.inputs.length || rule.inputs.length > 1024 ||
        new Set(rule.inputs.map(ref => canonical(ref))).size !== rule.inputs.length) throw new TypeError();
    return rule;
  } catch (cause) {
    throw new HostError("InvalidSelection", {}, { cause });
  }
}

export function pinOf(doc: Doc, pin: SelectionPin) {
  if (isRevision(pin) || (isCommitPin(pin) && pin.doc === doc)) return structuredClone(pin);
  throw new HostError("InvalidSelectionInput");
}

export function inputOf(pin: SelectionPin): { input: Revision; inputPin?: CommitPin } {
  return "commitDigest" in pin
    ? { input: { engine: pin.engine, tx: pin.tx, digest: pin.stateDigest }, inputPin: pin }
    : { input: pin };
}

export async function digest(value: unknown) {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(canonical(value))));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function verifyInput(doc: Doc, record: { input: Revision; inputPin?: SelectionPin }) {
  if (!isRevision(record.input)) corrupt();
  if (record.inputPin !== undefined && (!isCommitPin(record.inputPin) || record.inputPin.doc !== doc ||
      !equal(inputOf(record.inputPin).input, record.input))) corrupt();
}

export function selectionHistory<Ref>(actor: string, brain: BrainPort, log: SelectionLog<Ref>) {
  const idOf = ({ doc, name }: SelectionKey) => canonical([actor, doc, name]);
  async function verified(id: string, item: SelectionVersion<Ref> | undefined, at?: Tx) {
    try {
      if (!item || !isRevision(item.revision) || item.revision.engine !== engine ||
          (at !== undefined && at !== item.revision.tx)) return corrupt();
      const { revision, ...body } = item;
      const tx = BigInt(revision.tx);
      if (idOf(ruleOf(body.rule)) !== id || !isTx(body.definitionTx) || BigInt(body.definitionTx) > tx ||
          (tx === 0n ? body.base !== null || body.definitionTx !== "0"
            : !isRevision(body.base) || body.base.engine !== engine || BigInt(body.base.tx) + 1n !== tx) ||
          ![null, "RuntimeUnavailable", "EvaluationFailed"].includes(body.failure) ||
          revision.digest !== await digest({ id, body })) return corrupt();
      verifyInput(body.rule.doc, body);
      if (body.result) {
        const { result } = body;
        verifyInput(body.rule.doc, result);
        if (!Array.isArray(result.refs) || result.refs.length > 1024 || !isTx(result.tx) || !isTx(result.definitionTx) ||
            BigInt(result.definitionTx) > BigInt(result.tx) || BigInt(result.tx) > tx) return corrupt();
      }
      if (!body.failure) {
        const { result } = body;
        if (!result || result.tx !== revision.tx || result.definitionTx !== body.definitionTx ||
            !equal(result.inputPin ?? result.input, body.inputPin ?? body.input)) return corrupt();
        let matched = 0;
        for (const ref of body.rule.inputs) {
          if (matched < result.refs.length && equal(ref, result.refs[matched])) matched++;
        }
        if (matched !== result.refs.length) return corrupt();
      } else if (body.result !== null && (tx === 0n || !body.result || body.result.tx === revision.tx)) {
        return corrupt();
      }
      return item;
    } catch (cause) {
      return corrupt(cause);
    }
  }

  function verifyStep(base: Revision, revision: Revision) {
    try {
      if (brain.verify({ start: { ...base }, links: [{ base: { ...base }, revision: { ...revision } }],
        end: { ...revision } }).tx !== revision.tx) corrupt();
    } catch (cause) {
      corrupt(cause);
    }
  }

  async function at(key: SelectionKey, requested: Tx, head: Tx) {
    const id = idOf(key);
    const item = await verified(id, log.get(id, requested), requested);
    if (brain.checkRead) {
      try {
        if (brain.checkRead({ floor: "0", at: requested, head }).tx !== requested) corrupt();
      } catch (cause) {
        corrupt(cause);
      }
    }
    if (requested !== "0") {
      const previousTx = String(BigInt(requested) - 1n);
      const previous = await verified(id, log.get(id, previousTx), previousTx);
      if (previousTx !== "0") await verified(id, log.get(id, "0"), "0");
      if (!equal(item.base, previous.revision) ||
          item.definitionTx !== (equal(item.rule, previous.rule) ? previous.definitionTx : item.revision.tx) ||
          (item.failure && !equal(item.result, previous.result))) return corrupt();
      verifyStep(previous.revision, item.revision);
    }
    return item;
  }

  async function lookup(key: SelectionKey, requested?: Tx) {
    const latest = log.get(idOf(key));
    if (latest === undefined) return;
    const head = latest.revision;
    if (!isRevision(head) || head.engine !== engine) return corrupt();
    if (requested !== undefined && BigInt(requested) > BigInt(head.tx)) return;
    return at(key, requested ?? head.tx, head.tx);
  }

  return { idOf, at, lookup, verifyStep };
}
