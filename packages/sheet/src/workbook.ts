import { bindStore, createDurableHost, createSession, MemoryStorage, resolveBuild } from "@mayotray/host";
import type { Ctx, DurableHostOptions, Tx } from "@mayotray/host";
import type { Addr, Edit, MutationDiff, Name, Snapshot } from "./codec.js";
import { createBrainPort, createSheetKit } from "./kit.js";
import type { WasmSource } from "./kit.js";

type HostOptions = DurableHostOptions<Snapshot, Edit, MutationDiff, Name>;
type SheetStore = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };
export function createDurableSheet({ wasm, store }: { wasm: WasmSource; store: SheetStore }) {
  const services = createSession(store).store(store.doc);
  return bindWorkbook(resolveBuild(wasm), services, store.build);
}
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
    const { wasm, ...host } = bindStore(options);
    return openWorkbook(wasm, host);
  }
  const { module, ...host } = bindStore(options);
  return openWorkbook(module, host);
}

function openWorkbook(wasm: WasmSource, {
  storage = new MemoryStorage(),
  doc = '["local","sheet","workbook","1"]',
  actor = "local",
  authorize,
  sampleContext = sample,
  build,
  brain: suppliedBrain,
  ...options
}: WorkbookHostOptions) {
  const module = resolveBuild(wasm);
  const brain = suppliedBrain ?? createBrainPort({ wasm: module });
  // The permissive default is for a workbook with no policy at all. An undefined authorizeOperation is a mistake to refuse.
  const access = authorize === undefined && !("authorizeOperation" in options) ? () => true : authorize;
  return bindWorkbook(module, { ...options, brain, storage, doc, actor, sampleContext,
    ...(access !== undefined && { authorize: access }) }, build);
}

function bindWorkbook(module: WebAssembly.Module, store: SheetStore, build = "@mayotray/sheet@0.3.0") {
  const { brain, storage } = store;
  const kit = createSheetKit({ wasm: module });
  const { engine, tier } = kit.info();
  const host = createDurableHost({ ...store, kit, engine, tier, build });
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
    async findings(input: { at?: Tx } = {}) {
      const { state } = await host.read(input);
      return kit.findings({ state });
    },
  };
}
