import { bindStore, canonical, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { diff as wireDiff, fields, fromRows, toRows } from "./codec.js";
import { createFacts, FactsRefusal } from "./client.js";
import type { WasmSource } from "./client.js";
import { factsEngine } from "./model.js";
import type { Edit, Fact, Mutation, MutationDiff, Query, Snapshot } from "./model.js";

type Change = "added" | "removed";
type FactChange = { change: Change; fact: Fact };
type InputChange = (FactChange & { kind: "assertion" }) | { change: Change; kind: "rule"; id: string };

export type DurableMutationDiff = MutationDiff & {
  changedInputs: InputChange[];
  recomputedDependents: FactChange[];
};

type HostOptions = DurableHostOptions<Snapshot, Edit, DurableMutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };

function selectors(diff: MutationDiff) {
  const changedInputs: InputChange[] = [];
  const recomputedDependents: FactChange[] = [];
  for (const change of ["added", "removed"] as const) {
    for (const fact of diff.changedAssertions[change]) changedInputs.push({ change, kind: "assertion", fact });
    for (const { id } of diff.changedRules[change]) changedInputs.push({ change, kind: "rule", id });
    for (const fact of diff.changedDerived[change]) recomputedDependents.push({ change, fact });
  }
  return { changedInputs, recomputedDependents };
}

function journal({ state, diff }: Mutation): { state: Snapshot; diff: DurableMutationDiff } {
  return { state, diff: { ...diff, ...selectors(diff) } };
}

function validateDiff(value: unknown): boolean {
  if (!fields(value, "v", "baseTx", "tx", "changedAssertions", "changedDerived", "changedRules", "changedInputs", "recomputedDependents")) {
    return false;
  }
  const { changedInputs, recomputedDependents, ...diff } = value;
  return wireDiff(diff) && canonical(selectors(diff)) === canonical({ changedInputs, recomputedDependents });
}

export type DurableFactsOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableFacts(options: DurableFactsOptions): ReturnType<typeof openDurableFacts>;
export function createDurableFacts(wasm: WasmSource, options: DurableKitOptions): ReturnType<typeof openDurableFacts>;
export function createDurableFacts(...args: [DurableFactsOptions] | [WasmSource, DurableKitOptions]) {
  return args.length === 1 ? openDurableFacts(args[0].wasm, args[0].store) : openDurableFacts(...args);
}

function openDurableFacts(wasm: WasmSource, store: DurableKitOptions) {
  const { build = "@mayotray/facts@0.4.0", ...options } = bindStore(store);
  const facts = createFacts({ wasm });
  const kit: HostOptions["kit"] & Pick<typeof facts, "info" | "query" | "explain" | "derived"> = {
    ...facts,
    init({ ctx, names }) {
      if (names.length) throw new FactsRefusal("InvalidRequest");
      return facts.init({ ctx });
    },
    apply: input => journal(facts.apply(input)),
    transition: input => journal(facts.transition(input)),
    validateDiff,
    toRows,
    fromRows,
  };
  const host = createDurableHost<Snapshot, Edit, DurableMutationDiff, never>({
    ...options, kit, build, engine: factsEngine, tier: "full",
  });

  return {
    ...host,
    kit,
    brain: options.brain,
    storage: options.storage,
    info: facts.info,
    snapshot: host.read,
    async query({ at, ...input }: Query & { at?: Tx }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return facts.query({ ...input, state });
    },
    async explain({ at, fact }: { at?: Tx; fact: Fact }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return facts.explain({ state, fact });
    },
    async derived(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return facts.derived({ state });
    },
  };
}

export type DurableFacts = ReturnType<typeof createDurableFacts>;
