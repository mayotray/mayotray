import { bindStore, createDurableHost } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import { createPolicy, PolicyError } from "./policy.js";
import { engineId, mutationDiff } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type { Edit, MutationDiff, PolicyOptions, Request, Snapshot } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurablePolicyOptions = PolicyOptions & { store: DurableKitOptions };
type Read = { at?: Tx };
type Candidate = Read & { ctx: Ctx; edits: readonly Edit[] };

export function createPolicyKit(options: PolicyOptions) {
  const policy = createPolicy(options);
  return {
    ...policy,
    init({ ctx, names = [] }: { ctx: Ctx; names?: readonly never[] }) {
      if (!Array.isArray(names) || names.length !== 0) throw new PolicyError("InvalidRequest");
      return policy.init({ ctx });
    },
    toRows,
    fromRows,
    validateDiff: mutationDiff,
  };
}

export function createDurablePolicy(options: DurablePolicyOptions): DurablePolicy {
  return openDurablePolicy(options);
}

function openDurablePolicy({ wasm, store }: DurablePolicyOptions) {
  const kit = createPolicyKit({ wasm });
  const { build = "@mayotray/policy@0.3.0", ...config } = bindStore(store);
  const host = createDurableHost<Snapshot, Edit, MutationDiff, never>({ ...config, engine: engineId, tier: "full", build, kit });
  const stateAt = async (input: Read) => (await host.read(input)).state;
  return {
    ...host,
    kit,
    info: kit.info,
    snapshot: host.read,
    async inspect(input: Read = {}) {
      return kit.inspect({ state: await stateAt(input) });
    },
    async audit(input: Read = {}) {
      return kit.audit({ state: await stateAt(input) });
    },
    async trace(input: Read & { request: Request }) {
      return kit.trace({ state: await stateAt(input), request: input.request });
    },
    async impact(input: Candidate & { requests: readonly Request[] }) {
      return kit.impact({ state: await stateAt(input), ctx: input.ctx, edits: input.edits, requests: input.requests });
    },
    async preview(input: Candidate & { requests?: readonly Request[] }) {
      return kit.preview({ state: await stateAt(input), ctx: input.ctx, edits: input.edits,
        requests: input.requests === undefined ? [] : input.requests });
    },
  };
}

export interface DurablePolicy extends ReturnType<typeof openDurablePolicy> {}
