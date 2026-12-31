import { canonical, parseCanonical, type BrainPort, type Doc, type Revision, type Tx } from "@mayotray/host";
import type { ElementRef, Scalar } from "@mayotray/link";
import { sheetCell, slotElement, slotKeyOf } from "./endpoints.js";
import { TrayError } from "./error.js";
import { floatFromBits } from "./values.js";
import type { Authorization, OpenedEngine, TrayEvent } from "./types.js";

export type SelectionKey = { doc: Doc; name: string };
export type SelectionRule = SelectionKey & {
  inputs: readonly ElementRef[];
  block: { runtime: string; source: string };
};
export type SelectionRunner = (input: {
  block: SelectionRule["block"]; values: readonly Scalar[];
}) => readonly boolean[] | Promise<readonly boolean[]>;
export type SelectionVersion = {
  revision: Revision;
  base: Revision | null;
  rule: SelectionRule;
  definitionTx: Tx;
  input: Revision;
  failure: "RuntimeUnavailable" | "EvaluationFailed" | null;
  result: { tx: Tx; definitionTx: Tx; input: Revision; refs: ElementRef[] } | null;
};

export interface NamedSelections {
  define(rule: SelectionRule, expected: Tx | null): Promise<SelectionVersion>;
  read(key: SelectionKey, at?: Tx): Promise<SelectionVersion>;
  refresh(key: SelectionKey): Promise<SelectionVersion>;
}

/** Each scope is the canonical tuple [actor, doc, name]. Writes compare the current head. */
export interface SelectionLog {
  keys(actor: string): SelectionKey[];
  get(scope: string, at?: Tx): SelectionVersion | undefined;
  append(scope: string, expected: Tx | null, entry: SelectionVersion): void;
}

const runtime = "tray.scalar/1";

function validate(rule: SelectionRule) {
  if (typeof rule.doc !== "string" || typeof rule.name !== "string" || !rule.name.trim() ||
      rule.name.length > 128 || !Array.isArray(rule.inputs) || !rule.inputs.length || rule.inputs.length > 1024 ||
      new Set(rule.inputs.map(ref => canonical(ref))).size !== rule.inputs.length ||
      typeof rule.block?.runtime !== "string" || !rule.block.runtime || rule.block.runtime.length > 128 ||
      typeof rule.block.source !== "string" || rule.block.source.length > 32768 ||
      canonical(rule).length > 131072) throw new TrayError("InvalidSelection");
}

// A portable, bounded predicate language. Stored strings never enter a JS evaluator.
function predicate(source: string): (item: Scalar) => boolean {
  if (source === "present") return item => item.kind !== "blank";
  if (source.startsWith("text == ")) {
    const text = source.slice("text == ".length);
    return item => item.kind === "text" && item.value === text;
  }
  const match = /^number (>=|<=|>|<|==) (-?\d+(?:\.\d+)?)$/.exec(source);
  if (!match || !Number.isFinite(Number(match[2]))) throw new TrayError("InvalidPredicate");
  const threshold = Number(match[2]);
  return item => {
    if (item.kind !== "floatBits") return false;
    const value = floatFromBits(item.value);
    switch (match[1]) {
      case ">": return value > threshold;
      case "<": return value < threshold;
      case ">=": return value >= threshold;
      case "<=": return value <= threshold;
      default: return value === threshold;
    }
  };
}

async function digest(data: unknown) {
  const bytes = new TextEncoder().encode(canonical(data));
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

type Options = {
  actor: string;
  brain: BrainPort;
  authorize(input: Authorization): boolean | Promise<boolean>;
  engine(doc: Doc): OpenedEngine;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  log: SelectionLog | undefined;
  run: SelectionRunner | undefined;
  emit(event: TrayEvent): void;
};

export function namedSelections({ actor, brain, authorize, engine, exclusive, log, run, emit }: Options) {
  const scope = ({ doc, name }: SelectionKey) => canonical([actor, doc, name]);
  function storage() {
    if (!log) throw new TrayError("SelectionStorageUnavailable");
    return log;
  }

  async function access(doc: Doc, edit = false) {
    if (!await authorize({ doc, actor, action: "read" }) ||
        (edit && !await authorize({ doc, actor, action: "apply" }))) throw new TrayError("Forbidden");
    return engine(doc);
  }

  async function lookup(key: SelectionKey, at?: Tx) {
    const id = scope(key);
    const item = storage().get(id, at);
    if (!item) return undefined;
    const { revision, ...body } = item;
    if (scope(body.rule) !== id || (at !== undefined && at !== revision.tx) ||
        revision.engine !== "mayotray.tray.selection/1" || revision.digest !== await digest({ id, body })) {
      throw new TrayError("CorruptCoordinator");
    }
    if (item.base) brain.verify({ start: item.base, links: [{ base: item.base, revision }], end: revision });
    return item;
  }

  async function required(key: SelectionKey, at?: Tx) {
    const item = await lookup(key, at);
    if (!item) throw new TrayError("UnknownSelection");
    return item;
  }

  async function evaluate(rule: SelectionRule, previous: SelectionVersion | undefined, retry = false) {
    validate(rule);
    const opened = await access(rule.doc, true);
    for (const ref of rule.inputs) {
      if (!ref || typeof ref !== "object") throw new TrayError("InvalidEndpoint");
      const cell = "sheetCell" in ref;
      if ((opened.kind === "sheet") !== cell) throw new TrayError("InvalidEndpoint");
      const normalized = cell
        ? sheetCell(ref.sheetCell)
        : slotElement(opened.kind, slotKeyOf(ref));
      if (canonical(ref) !== canonical(normalized)) {
        throw new TrayError("InvalidEndpoint");
      }
    }
    const input = await opened.host.head();
    const changed = !previous || canonical(previous.rule) !== canonical(rule);
    if (!changed && canonical(previous.input) === canonical(input) && !(retry && previous.failure)) return previous;
    const id = scope(rule);
    const base = previous?.revision ?? null;
    const plan = brain.plan({
      method: base ? "apply" : "create", head: base, baseTx: base?.tx ?? null, at: null,
      sourceHead: null, prior: null, fingerprint: await digest({ id, rule, input, base }),
    });
    if (plan.action !== "stage") throw new TrayError("InvalidSelectionPlan");
    const definitionTx = changed ? plan.tx : previous.definitionTx;
    let result = previous?.result ?? null;
    let failure: SelectionVersion["failure"] = null;
    // Read one authorized source revision throughout, even when another writer advances the head.
    try {
      const values: Scalar[] = [];
      for (const ref of rule.inputs) values.push(await opened.readScalar(ref, input.tx));
      const block = rule.block;
      if (block.runtime !== runtime && !run) failure = "RuntimeUnavailable";
      else {
        const mask = block.runtime === runtime
          ? values.map(predicate(block.source))
          : await run!({ block: structuredClone(block), values: structuredClone(values) });
        if (!Array.isArray(mask) || mask.length !== values.length ||
            Array.from(mask).some(flag => typeof flag !== "boolean")) throw new TrayError("InvalidMembership");
        const refs = rule.inputs.filter((_, i) => mask[i]);
        result = { tx: plan.tx, definitionTx, input, refs };
      }
    } catch {
      failure = "EvaluationFailed";
    }
    const body = { base, rule, definitionTx, input, failure, result };
    const revision = { tx: plan.tx, engine: "mayotray.tray.selection/1", digest: await digest({ id, body }) };
    if (base) brain.verify({ start: base, links: [{ base, revision }], end: revision });
    const entry = { ...body, revision };
    await access(rule.doc, true);
    if (canonical(await opened.host.head()) !== canonical(input)) throw new TrayError("SelectionConflict");
    storage().append(id, base?.tx ?? null, entry);
    emit({ type: "selection", key: { doc: rule.doc, name: rule.name }, revision: { ...revision }, failure,
      membershipChanged: !failure && canonical(previous?.result?.refs ?? null) !== canonical(result?.refs ?? null),
    });
    return structuredClone(entry);
  }

  const api: NamedSelections = {
    define(input, expected) {
      const rule = parseCanonical(canonical(input)) as SelectionRule;
      return exclusive(async () => {
        validate(rule);
        await access(rule.doc);
        const previous = await lookup(rule);
        if ((previous?.revision.tx ?? null) !== expected) throw new TrayError("SelectionConflict");
        return evaluate(rule, previous);
      });
    },
    async read(key, at) {
      const copy = { doc: key.doc, name: key.name };
      await access(copy.doc);
      return required(copy, at);
    },
    refresh(key) {
      const copy = { doc: key.doc, name: key.name };
      return exclusive(async () => {
        await access(copy.doc, true);
        const previous = await required(copy);
        return evaluate(previous.rule, previous, true);
      });
    },
  };

  // Reconcile at the same barrier as Link. Catalog reads never call the agent.
  async function reconcile(refresh: boolean) {
    const stale: SelectionKey[] = [];
    for (const key of log?.keys(actor) ?? []) {
      try {
        const opened = await access(key.doc);
        const prior = await required(key);
        if (canonical(prior.input) !== canonical(await opened.host.head())) {
          if (!refresh || (await evaluate(prior.rule, prior)).failure) stale.push(key);
        } else if (prior.failure) {
          stale.push(key);
        }
      } catch (error) {
        if (error instanceof TrayError && error.code === "CorruptCoordinator") throw error;
        stale.push(key);
      }
    }
    return stale;
  }
  return { api, reconcile };
}
