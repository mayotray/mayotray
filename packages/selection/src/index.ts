import { canonical, HostError, parseCanonical, type BrainPort, type Doc, type Revision, type Tx } from "@mayotray/host";

export type SelectionKey = { doc: Doc; name: string };
export type SelectionRule<Ref> = SelectionKey & {
  inputs: readonly Ref[];
  block: { runtime: string; source: string };
};
/** Inline application data, such as a grayscale PNG, bound to one successful evaluation. */
export type SelectionArtifact = { mediaType: string; base64: string };
export type SelectionResolution = readonly boolean[] | {
  membership: readonly boolean[];
  artifact: SelectionArtifact;
} | null;

export type SelectionVersion<Ref> = {
  revision: Revision;
  base: Revision | null;
  rule: SelectionRule<Ref>;
  definitionTx: Tx;
  input: Revision;
  failure: "RuntimeUnavailable" | "EvaluationFailed" | null;
  result: { tx: Tx; definitionTx: Tx; input: Revision; refs: Ref[]; artifact?: SelectionArtifact } | null;
};

export interface NamedSelections<Ref> {
  define(rule: SelectionRule<Ref>, expected: Tx | null): Promise<SelectionVersion<Ref>>;
  read(key: SelectionKey, at?: Tx): Promise<SelectionVersion<Ref>>;
  refresh(key: SelectionKey): Promise<SelectionVersion<Ref>>;
}

/** Each scope is the canonical tuple [actor, doc, name]. Writes compare the current head. */
export interface SelectionLog<Ref> {
  keys(actor: string): SelectionKey[];
  get(scope: string, at?: Tx): SelectionVersion<Ref> | undefined;
  append(scope: string, expected: Tx | null, entry: SelectionVersion<Ref>): void;
}

export function createMemorySelectionLog<Ref>(): SelectionLog<Ref> {
  const versions = new Map<string, SelectionVersion<Ref>[]>();
  return {
    keys(actor) {
      const keys = [];
      for (const key of versions.keys()) {
        const [owner, doc, name] = parseCanonical(key) as string[];
        if (owner === actor && doc && name) keys.push({ doc, name });
      }
      return keys;
    },
    get(scope, at) {
      const rows = versions.get(scope);
      const row = at === undefined ? rows?.at(-1) : rows?.find(entry => entry.revision.tx === at);
      return row && structuredClone(row);
    },
    append(scope, expected, entry) {
      const rows = versions.get(scope) ?? [];
      if ((rows.at(-1)?.revision.tx ?? null) !== expected) throw new HostError("SelectionConflict");
      rows.push(structuredClone(entry));
      versions.set(scope, rows);
    },
  };
}

function validate<Ref>(rule: SelectionRule<Ref>) {
  if (typeof rule.doc !== "string" || typeof rule.name !== "string" || !rule.doc || !rule.name.trim() ||
      rule.name.length > 128 || !Array.isArray(rule.inputs) || !rule.inputs.length || rule.inputs.length > 1024 ||
      new Set(rule.inputs.map(ref => canonical(ref))).size !== rule.inputs.length ||
      typeof rule.block?.runtime !== "string" || !rule.block.runtime || rule.block.runtime.length > 128 ||
      typeof rule.block.source !== "string" || rule.block.source.length > 32768 ||
      canonical(rule).length > 131072) throw new HostError("InvalidSelection");
}

function materialize<Ref>(inputs: readonly Ref[], output: NonNullable<SelectionResolution>) {
  const flags = "membership" in output ? output.membership : output;
  if (!Array.isArray(flags) || flags.length !== inputs.length ||
      Array.from(flags).some(flag => typeof flag !== "boolean")) throw new HostError("InvalidMembership");
  const refs = inputs.filter((_, i) => flags[i]);
  if (!("membership" in output)) return { refs };

  const { mediaType, base64 } = output.artifact;
  if (typeof mediaType !== "string" || !mediaType.trim() || mediaType.length > 128 ||
      typeof base64 !== "string" || !base64 || base64.length > 4 * 1024 * 1024 ||
      btoa(atob(base64)) !== base64) throw new HostError("InvalidArtifact");
  return { refs, artifact: { mediaType, base64 } };
}

async function digest(data: unknown) {
  const bytes = new TextEncoder().encode(canonical(data));
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export type SelectionOptions<Ref> = {
  actor: string;
  brain: BrainPort;
  authorize(input: { doc: Doc; actor: string; action: "read" | "apply" }): boolean | Promise<boolean>;
  validateInputs?(rule: SelectionRule<Ref>): void;
  head(doc: Doc): Promise<Revision>;
  /** Return one flag per input with an optional artifact, or null for an unavailable runtime. */
  resolve(rule: SelectionRule<Ref>, input: Revision): SelectionResolution | Promise<SelectionResolution>;
  log?: SelectionLog<Ref>;
  onChange?(event: { key: SelectionKey; revision: Revision; membershipChanged: boolean; failure: SelectionVersion<Ref>["failure"] }): void;
  exclusive?<T>(run: () => Promise<T>): Promise<T>;
};

export function createSelections<Ref>({
  actor, brain, authorize, head, validateInputs, resolve, log = createMemorySelectionLog<Ref>(),
  onChange, exclusive = run => run(),
}: SelectionOptions<Ref>) {
  const scope = ({ doc, name }: SelectionKey) => canonical([actor, doc, name]);
  async function access(doc: Doc, edit = false) {
    if (!await authorize({ doc, actor, action: "read" }) ||
        (edit && !await authorize({ doc, actor, action: "apply" }))) throw new HostError("Forbidden");
  }

  async function lookup(key: SelectionKey, at?: Tx) {
    const id = scope(key);
    const item = log.get(id, at);
    if (!item) return undefined;
    const { revision, ...body } = item;
    if (scope(body.rule) !== id || (at !== undefined && at !== revision.tx) ||
        !["mayotray.selection/1", "mayotray.tray.selection/1"].includes(revision.engine) || revision.digest !== await digest({ id, body })) {
      throw new HostError("CorruptCoordinator");
    }
    if (item.base) brain.verify({ start: item.base, links: [{ base: item.base, revision }], end: revision });
    return item;
  }

  async function required(key: SelectionKey, at?: Tx) {
    const item = await lookup(key, at);
    if (!item) throw new HostError("UnknownSelection");
    return item;
  }

  async function evaluate(rule: SelectionRule<Ref>, previous: SelectionVersion<Ref> | undefined, retry = false) {
    await access(rule.doc, true);
    validateInputs?.(structuredClone(rule));
    const input = structuredClone(await head(rule.doc));
    const changed = !previous || canonical(previous.rule) !== canonical(rule);
    if (!changed && canonical(previous.input) === canonical(input) && !(retry && previous.failure)) return previous;
    const id = scope(rule);
    const base = previous?.revision ?? null;
    const plan = brain.plan({
      method: base ? "apply" : "create", head: base, baseTx: base?.tx ?? null, at: null,
      sourceHead: null, prior: null, fingerprint: await digest({ id, rule, input, base }),
    });
    if (plan.action !== "stage") throw new HostError("InvalidSelectionPlan");
    const definitionTx = changed ? plan.tx : previous.definitionTx;
    let result = previous?.result ?? null;
    let failure: SelectionVersion<Ref>["failure"] = null;
    try {
      const output = await resolve(structuredClone(rule), structuredClone(input));
      if (output === null) failure = "RuntimeUnavailable";
      else result = { tx: plan.tx, definitionTx, input, ...materialize(rule.inputs, output) };
    } catch {
      failure = "EvaluationFailed";
    }
    const body = { base, rule, definitionTx, input, failure, result };
    const revision = { tx: plan.tx, engine: base?.engine ?? "mayotray.selection/1", digest: await digest({ id, body }) };
    if (base) brain.verify({ start: base, links: [{ base, revision }], end: revision });
    const entry = { ...body, revision };
    await access(rule.doc, true);
    if (canonical(await head(rule.doc)) !== canonical(input)) throw new HostError("SelectionConflict");
    log.append(id, base?.tx ?? null, entry);
    const prior = previous?.result;
    const membershipChanged = !failure && (canonical(prior?.refs ?? null) !== canonical(result?.refs ?? null) ||
      prior?.artifact?.mediaType !== result?.artifact?.mediaType || prior?.artifact?.base64 !== result?.artifact?.base64);
    onChange?.({ key: { doc: rule.doc, name: rule.name }, revision: { ...revision }, failure,
      membershipChanged,
    });
    return structuredClone(entry);
  }

  const api: NamedSelections<Ref> = {
    define(input, expected) {
      const rule = parseCanonical(canonical(input)) as SelectionRule<Ref>;
      return exclusive(async () => {
        validate(rule);
        await access(rule.doc);
        const previous = await lookup(rule);
        if ((previous?.revision.tx ?? null) !== expected) throw new HostError("SelectionConflict");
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

  async function reconcile(refresh: boolean) {
    const stale: SelectionKey[] = [];
    for (const key of log.keys(actor)) {
      try {
        await access(key.doc);
        const prior = await required(key);
        if (canonical(prior.input) !== canonical(await head(key.doc))) {
          if (!refresh || (await evaluate(prior.rule, prior)).failure) stale.push(key);
        } else if (prior.failure) {
          stale.push(key);
        }
      } catch (error) {
        if (error instanceof HostError && error.code === "CorruptCoordinator") throw error;
        stale.push(key);
      }
    }
    return stale;
  }
  return { ...api, reconcile };
}
