import { canonical, createDurableHost, HostError, parseCanonical } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { createWorkflow } from "./workflow.js";
import { diff, engineId } from "./protocol.js";
import type { Blueprint, Edit, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, Blueprint>;
export type WorkflowStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurableWorkflowOptions = { wasm: WasmSource; store: WorkflowStoreOptions; blueprint: Blueprint };

export function createDurableWorkflow({ wasm, store, blueprint }: DurableWorkflowOptions) {
  const kit = createWorkflow({ wasm });
  const initialBlueprint = parseCanonical(canonical(blueprint)) as Blueprint;
  const host = createDurableHost<Snapshot, Edit, MutationDiff, Blueprint>({
    ...store,
    engine: engineId,
    tier: "core",
    build: store.build ?? "@mayotray/workflow@0.0.28-rev.1",
    kit: {
      ...kit,
      validateDiff: diff,
      init({ names, ctx }) {
        if (names.length !== 1 || names[0] === undefined) throw new HostError("InvalidRequest");
        return kit.init({ ctx, blueprint: names[0] });
      },
    },
  });

  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    create(input: Omit<Parameters<typeof host.create>[0], "names">) {
      return host.create({ ...input, names: [initialBlueprint] });
    },
    async checkSlas(atUtc: number, input?: { at?: Tx }) {
      const { state } = await host.read(input);
      return kit.checkSlas({ state, atUtc });
    },
  };
}

export type DurableWorkflow = ReturnType<typeof createDurableWorkflow>;
