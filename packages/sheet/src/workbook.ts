import { createDurableHost, MemoryStorage, resolveBuild } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import type { Addr, Edit, MutationDiff, Name, Snapshot } from "./codec.js";
import { createBrainPort, createSheetKit } from "./kit.js";
import type { WasmSource } from "./kit.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, Name>;
type WorkbookHostOptions = Partial<Omit<HostOptions, "kit" | "engine" | "tier">>;
export type WorkbookOptions = { module: WasmSource } & WorkbookHostOptions;
export type WorkbookWasmOptions = { wasm: WasmSource } & WorkbookHostOptions;

function sample(): Ctx {
  const seed = crypto.getRandomValues(new BigUint64Array(1))[0]!;
  return { clockMs: String(Date.now()), seed: String(seed >> 1n), timeZone: "UTC", tzVersion: "2026e" };
}

export function createWorkbook(options: WorkbookWasmOptions): ReturnType<typeof openWorkbook>;
export function createWorkbook(options: WorkbookOptions): ReturnType<typeof openWorkbook>;
export function createWorkbook(options: WorkbookWasmOptions | WorkbookOptions) {
  if ("wasm" in options) {
    const { wasm, ...host } = options;
    return openWorkbook(wasm, host);
  }
  const { module, ...host } = options;
  return openWorkbook(module, host);
}

function openWorkbook(wasm: WasmSource, {
  storage = new MemoryStorage(),
  doc = '["local","sheet","workbook","1"]',
  actor = "local",
  authorize = () => true,
  sampleContext = sample,
  build = "@mayotray/sheet@0.3.0",
  brain: suppliedBrain,
  ...options
}: WorkbookHostOptions) {
  const module = resolveBuild(wasm);
  const brain = suppliedBrain ?? createBrainPort({ wasm: module });
  const kit = createSheetKit({ wasm: module });
  const { engine, tier } = kit.info();
  const host = createDurableHost({
    ...options, kit, brain, storage, doc, actor, authorize, sampleContext, engine, tier, build,
  });
  return {
    ...host,
    info: kit.info,
    kit,
    brain,
    storage,
    snapshot: host.read,
    async read({ at, ...range }: Addr & { height: number; width: number; at?: Tx; display?: boolean; formats?: boolean }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return kit.read({ ...range, state });
    },
    async integrity(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return kit.integrity({ state });
    },
    async formulaGraph(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return kit.formulaGraph({ state });
    },
  };
}
