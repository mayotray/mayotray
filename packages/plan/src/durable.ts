import { bindStore, canonical, createDurableHost, HostError, parseCanonical } from "@mayotray/host";
import type { AuthorizationContext, DurableHostOptions, Tx } from "@mayotray/host";
import { createPlan } from "./plan.js";
import { diff, engineId } from "./protocol.js";
import type { CalendarInput, Edit, MutationDiff, Snapshot, WasmSource } from "./types.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, CalendarInput>;
export type PlanStoreOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export type DurablePlanOptions = { wasm: WasmSource; store: PlanStoreOptions; calendar: CalendarInput };

export function createDurablePlan({ wasm, store, calendar }: DurablePlanOptions) {
  const kit = createPlan({ wasm });
  const initialCalendar = parseCanonical(canonical(calendar)) as CalendarInput;
  const host = createDurableHost<Snapshot, Edit, MutationDiff, CalendarInput>({
    ...bindStore(store),
    engine: engineId,
    tier: "core",
    build: store.build ?? "@mayotray/plan@0.3.0",
    kit: {
      ...kit,
      validateDiff: diff,
      init({ names, ctx }) {
        if (names.length !== 1 || names[0] === undefined) throw new HostError("InvalidRequest");
        return kit.init({ ctx, calendar: names[0] });
      },
    },
  });

  return {
    ...host,
    info: kit.info,
    kit,
    snapshot: host.read,
    create(input: Omit<Parameters<typeof host.create>[0], "names">, attribution?: AuthorizationContext) {
      return host.create({ ...input, names: [initialCalendar] }, attribution);
    },
    async schedule(input?: { at?: Tx }) {
      const { state } = await host.read(input);
      return kit.schedule({ state });
    },
    async drivingEdges(input?: { at?: Tx }) {
      const { state } = await host.read(input);
      return kit.drivingEdges({ state });
    },
    async compare({ at, baseline }: { at?: Tx; baseline: Snapshot }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return kit.compare({ baseline, state });
    },
  };
}

export type DurablePlan = ReturnType<typeof createDurablePlan>;
