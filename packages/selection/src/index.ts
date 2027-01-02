import { bindStore, canonical, HostError, type AuthorizationContext, type Doc } from "@mayotray/host";
import { attribution, selectionAccess } from "./access.js";
import { digest, equal, inputOf, keyOf, pinOf, ruleOf, selectionHistory } from "./history.js";
import { catalogLimit, compareKeys, corrupt, createMemorySelectionLog, engine, isTx } from "./log.js";
import type {
  SelectionChange, SelectionHandle, SelectionInspection, SelectionKey, SelectionOptions, SelectionPin, SelectionRule,
  SelectionVersion,
} from "./types.js";

export type * from "./types.js";
export { createMemorySelectionLog } from "./log.js";

function sampleInput(doc: Doc, raw: SelectionPin) {
  const pin = pinOf(doc, raw);
  return { pin, key: canonical(pin) };
}

export function createSelections<Ref>(options: SelectionOptions<Ref>): SelectionHandle<Ref> {
  const bound = bindStore(options);
  const { actor, brain } = bound;
  const log = options.log ?? createMemorySelectionLog<Ref>();
  const access = selectionAccess(bound);
  const history = selectionHistory(actor, brain, log);
  const head = options.head.bind(options);
  const resolve = options.resolve.bind(options);
  const validateInputs = options.validateInputs?.bind(options);
  const guard = options.guardInput?.bind(options);
  const onChange = options.onChange?.bind(options);
  const exclusive = options.exclusive?.bind(options) ?? (<T>(run: () => Promise<T>) => run());
  const denied = (error: unknown) => error instanceof HostError && error.code === "Forbidden";
  const capturedInput = (entry: SelectionVersion<Ref>) => entry.inputPin ?? entry.input;

  async function allowed(key: SelectionKey, call?: AuthorizationContext) {
    try {
      await access(key, undefined, "request", call);
      return true;
    } catch (error) {
      if (!denied(error)) throw error;
      return false;
    }
  }

  async function evaluate(rule: SelectionRule<Ref>, previous: SelectionVersion<Ref> | undefined,
    sample: ReturnType<typeof sampleInput>, mode: "define" | "refresh" | "reconcile", call: AuthorizationContext) {
    validateInputs?.(structuredClone(rule));
    const op = mode === "define" ? mode : "refresh";
    const { pin } = sample;
    const captured = inputOf(pin);
    const changed = !previous || (previous.rule !== rule && !equal(previous.rule, rule));
    const id = history.idOf(rule);
    if (mode !== "reconcile" && previous && !changed && canonical(capturedInput(previous)) === sample.key &&
        !(mode === "refresh" && previous.failure)) {
      await access(rule, op, "commit", call);
      if (sampleInput(rule.doc, await head(rule.doc)).key !== sample.key ||
          !equal(log.get(id)?.revision ?? null, previous.revision)) throw new HostError("SelectionConflict");
      return { entry: previous, appended: false };
    }
    const base = previous?.revision ?? null;
    const plan = brain.plan({
      method: base ? "apply" : "create", head: base && { ...base }, baseTx: base?.tx ?? null, at: null,
      sourceHead: null, prior: null, fingerprint: await digest({ id, rule, pin, base }),
    });
    if (plan.action !== "stage" || plan.baseTx !== (base?.tx ?? null) || plan.at !== null ||
        !isTx(plan.tx) || plan.tx !== (base ? String(BigInt(base.tx) + 1n) : "0")) {
      throw new HostError("InvalidSelectionPlan");
    }
    const definitionTx = changed ? plan.tx : previous.definitionTx;
    let result = previous?.result ?? null;
    let failure: SelectionVersion<Ref>["failure"] = null;
    try {
      const mask = await resolve(structuredClone(rule), { ...captured.input });
      if (mask === null) {
        failure = "RuntimeUnavailable";
      } else {
        if (!Array.isArray(mask) || mask.length !== rule.inputs.length) throw new HostError("InvalidMembership");
        const flags = Array.from(mask);
        if (flags.length !== rule.inputs.length || flags.some(flag => typeof flag !== "boolean")) {
          throw new HostError("InvalidMembership");
        }
        result = { tx: plan.tx, definitionTx, ...captured, refs: rule.inputs.filter((_, i) => flags[i]) };
      }
    } catch {
      failure = "EvaluationFailed";
    }
    const body = { base, rule, definitionTx, ...captured, failure, result };
    const revision = { tx: plan.tx, engine, digest: await digest({ id, body }) };
    if (base) history.verifyStep(base, revision);
    const entry = { ...body, revision };
    const event: SelectionChange = {
      key: keyOf(rule), revision: { ...revision }, failure,
      membershipChanged: !failure && !equal(previous?.result?.refs ?? null, result?.refs ?? null),
    };
    await access(rule, undefined, "request", call);
    await access(rule, op, "commit", call);
    if (sampleInput(rule.doc, await head(rule.doc)).key !== sample.key) throw new HostError("SelectionConflict");
    log.append(id, base?.tx ?? null, entry, guard && (() => guard(rule.doc, structuredClone(pin))));
    try {
      void Promise.resolve(onChange?.(event)).catch(() => {});
    } catch {}
    return { entry: structuredClone(entry), appended: true };
  }

  async function scan(pins: ReadonlyMap<Doc, SelectionPin> | undefined, apply: boolean,
    call: AuthorizationContext): Promise<SelectionInspection> {
    const catalog = log.snapshot(actor);
    if (!isTx(catalog.epoch) || catalog.heads.length > catalogLimit) return corrupt();
    const reviewed: { key: SelectionKey; stale: boolean }[] = [];
    let withheld = 0;
    let appended = 0n;
    const samples = new Map<Doc, ReturnType<typeof sampleInput> | undefined>();
    for (const { key, tx } of catalog.heads) {
      if ((pins && !pins.has(key.doc)) || !await allowed(key, call)) {
        withheld++;
        continue;
      }
      if (!samples.has(key.doc)) {
        try {
          samples.set(key.doc, sampleInput(key.doc, pins ? pins.get(key.doc)! : await head(key.doc)));
        } catch {
          samples.set(key.doc, undefined);
        }
      }
      const sample = samples.get(key.doc);
      if (!sample) {
        withheld++;
        continue;
      }
      const prior = await history.at(key, tx, tx);
      const moved = canonical(capturedInput(prior)) !== sample.key;
      let stale = moved || prior.failure !== null;
      if (apply && moved) {
        try {
          await access(key, "refresh", "request", call);
          const outcome = await evaluate(prior.rule, prior, sample, "reconcile", call);
          stale = outcome.entry.failure !== null;
          if (outcome.appended) appended++;
        } catch (error) {
          if (denied(error)) {
            withheld++;
            continue;
          }
          if (error instanceof HostError && error.code === "CorruptCoordinator") throw error;
          stale = true;
        }
      }
      reviewed.push({ key, stale });
    }
    const staleSelections: SelectionKey[] = [];
    for (const { key, stale } of reviewed) {
      if (!await allowed(key, call)) withheld++;
      else if (stale) staleSelections.push(key);
    }
    const epoch = String(BigInt(catalog.epoch) + appended);
    return { staleSelections: staleSelections.sort(compareKeys), withheld, consistent: log.epoch() === epoch, epoch };
  }

  async function reconcileLocked(apply: boolean, call?: AuthorizationContext) {
    return scan(undefined, apply, attribution(call));
  }

  return {
    async define(input, expected, call) {
      const rule = ruleOf(input);
      if (expected !== null && !isTx(expected)) throw new HostError("InvalidSelection");
      const context = attribution(call);
      return exclusive(async () => {
        await access(rule, undefined, "request", context);
        await access(rule, "define", "request", context);
        const prior = await history.lookup(rule);
        if ((prior?.revision.tx ?? null) !== expected) throw new HostError("SelectionConflict");
        return (await evaluate(rule, prior, sampleInput(rule.doc, await head(rule.doc)), "define", context)).entry;
      });
    },
    async read(input, at) {
      const key = keyOf(input);
      if (at !== undefined && !isTx(at)) throw new HostError("InvalidSelection");
      await access(key);
      const entry = await history.lookup(key, at);
      await access(key);
      if (!entry) throw new HostError("UnknownSelection");
      return entry;
    },
    async refresh(input, call) {
      const key = keyOf(input);
      const context = attribution(call);
      return exclusive(async () => {
        await access(key, undefined, "request", context);
        await access(key, "refresh", "request", context);
        const prior = await history.lookup(key);
        if (!prior) throw new HostError("UnknownSelection");
        return (await evaluate(prior.rule, prior, sampleInput(key.doc, await head(key.doc)), "refresh", context)).entry;
      });
    },
    epoch: () => log.epoch(),
    async inspect(pins) {
      const captured = new Map(Array.from(pins, ([doc, pin]) => [doc, structuredClone(pin)]));
      return scan(captured, false, {});
    },
    async reconcile(apply, call) {
      const context = attribution(call);
      return apply ? exclusive(() => scan(undefined, true, context)) : scan(undefined, false, context);
    },
    reconcileLocked,
  };
}
