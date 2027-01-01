import { bindStore, canonical, createDurableHost, createWasmBrainPort, HostError } from "@mayotray/host";
import type { BaseDiff, Doc, DurableHostOptions, StorageAdapter } from "@mayotray/host";

export interface DocumentObjects<Stub> {
  getByName(name: Doc): Stub;
}

export interface FacetWorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | WebAssembly.Module | {
    js?: string;
    text?: string;
    data?: ArrayBuffer;
    wasm?: WebAssembly.Module;
  }>;
}

interface Facets<FacetClass, Stub> {
  get(name: string, start: () => { class: FacetClass }): Stub;
}

interface WorkerLoader<FacetClass> {
  get(id: string, code: () => Promise<FacetWorkerCode & { globalOutbound: null }>): {
    getDurableObjectClass(name: string): FacetClass;
  };
}

export function facetDocuments<FacetClass, Stub>(options: {
  facets: Facets<FacetClass, Stub>;
  loader: WorkerLoader<FacetClass>;
  codeId: string;
  className: string;
  code: () => FacetWorkerCode | Promise<FacetWorkerCode>;
}): DocumentObjects<Stub> {
  const { facets, loader, codeId, className, code } = options;
  return {
    getByName: doc => facets.get(doc, () => ({
      class: loader.get(codeId, async () => ({ ...await code(), globalOutbound: null }))
        .getDurableObjectClass(className),
    })),
  };
}

export async function routeDocument<Input, Stub, Output>(
  input: Input,
  authorize: (input: Input) => Doc | null | Promise<Doc | null>,
  objects: DocumentObjects<Stub>,
  dispatch: (stub: Stub, doc: Doc) => Output | Promise<Output>,
): Promise<Output> {
  const doc = await authorize(input);
  if (typeof doc !== "string" || !doc || !doc.isWellFormed()) throw new HostError("Forbidden");
  return dispatch(objects.getByName(doc), doc);
}

export function routedStorage(
  resolve: (doc: Doc) => StorageAdapter | Promise<StorageAdapter>,
  capabilities: Pick<StorageAdapter, "supportsReceiptPruning"> = {},
): StorageAdapter {
  const supportsReceiptPruning = capabilities.supportsReceiptPruning === true;
  const storageIds = new WeakMap<StorageAdapter, string>();
  async function call<T>(doc: Doc, op: (storage: StorageAdapter) => T | Promise<T>): Promise<T> {
    return structuredClone(await op(await resolve(doc)));
  }
  return {
    head: doc => call(doc, storage => storage.head(doc)),
    historyIdentity: doc => call(doc, async storage => {
      if (storage.historyIdentity) return storage.historyIdentity(doc);
      if (!await storage.head(doc)) throw new HostError("SourceUnavailable", { doc });
      let id = storageIds.get(storage);
      if (!id) storageIds.set(storage, id = crypto.randomUUID());
      return canonical([id, doc, storage.generation ?? 0]);
    }),
    headCommitDigest: doc => call(doc, storage => storage.headCommitDigest?.(doc) ?? null),
    receipt: (doc, id) => call(doc, storage => storage.receipt(doc, id)),
    load: (doc, at) => call(doc, storage => storage.load(doc, at)),
    range: (doc, after, through, includeCommit) => call(doc, storage => storage.range(doc, after, through, includeCommit)),
    floor: doc => call(doc, storage => storage.floor?.(doc) ?? Promise.resolve("0")),
    supportsReceiptPruning,
    compact: (doc, floor, checkpoint, digest, options) => call(doc, storage => {
      const prune = options?.pruneReceiptsBeforeTx !== undefined;
      if (!storage.floor || !storage.compact || (prune && (!supportsReceiptPruning || storage.supportsReceiptPruning !== true))) {
        throw new HostError("CapabilityNotInstalled");
      }
      return storage.compact(doc, floor, checkpoint, digest, options);
    }),
    commit: (doc, proposal) => call(doc, storage => storage.commit(doc, proposal)),
  };
}

export function createWorkerHost<S, E, D extends BaseDiff, N = unknown>(
  module: WebAssembly.Module,
  options: Omit<DurableHostOptions<S, E, D, N>, "brain">,
) {
  return createDurableHost({ ...bindStore(options), brain: createWasmBrainPort(module) });
}
