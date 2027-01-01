import { HostError } from "./brain.js";
import type { DurableHostOptions } from "./commit.js";
import { MemoryStorage } from "./memory.js";
import type { BaseDiff, BrainPort } from "./types.js";

export type SessionOptions<S = never, E = never, D extends BaseDiff = never> = Pick<DurableHostOptions<S, E, D>,
  "actor" | "authorize" | "authorizeOperation" | "authorizationContext" | "brain" | "storage" | "sampleContext" |
  "sampleRecordedAtMs" | "requireBuild" | "archive" | "resolveKit"> & { clock?(): string | Promise<string> };
export type SessionStore<S = never, E = never, D extends BaseDiff = never> = SessionOptions<S, E, D> & { doc: string };

type OpenInput<F> = F extends { (options: infer O): unknown; (...args: never[]): unknown }
  ? { [K in keyof O as Exclude<K, "store">]: K extends "wasm" ? O[K] & object : O[K] }
  : object;

/** Bind shared services once. Opening a handle never creates, copies or links a document. */
export function createSession<S = never, E = never, D extends BaseDiff = never>(options: SessionOptions<S, E, D>) {
  if (!options) throw new HostError("InvalidSession");
  const { actor, brain, storage, authorize, authorizeOperation, authorizationContext, sampleContext, sampleRecordedAtMs,
    requireBuild, archive, resolveKit, clock } = options;
  if (typeof actor !== "string" || !actor ||
      [brain?.plan, brain?.verify, brain?.window, storage?.commit, storage?.head, storage?.load,
        storage?.range, storage?.receipt, authorize ?? authorizeOperation, sampleContext].some(fn => typeof fn !== "function") ||
      [authorize, authorizeOperation, sampleRecordedAtMs, resolveKit, clock].some(fn => fn !== undefined && typeof fn !== "function") ||
      (archive !== undefined && (typeof archive?.get !== "function" || typeof archive?.put !== "function")) ||
      (requireBuild !== undefined && typeof requireBuild !== "boolean")) {
    throw new HostError("InvalidSession");
  }
  const services: SessionOptions<S, E, D> = {
    actor, brain, storage, sampleContext: sampleContext.bind(options),
  };
  if (authorize) services.authorize = authorize.bind(options);
  if (authorizeOperation) services.authorizeOperation = authorizeOperation.bind(options);
  if (authorizationContext !== undefined) services.authorizationContext = authorizationContext;
  if (sampleRecordedAtMs) services.sampleRecordedAtMs = sampleRecordedAtMs.bind(options);
  if (clock) services.clock = clock.bind(options);
  if (resolveKit) services.resolveKit = resolveKit.bind(options);
  if (requireBuild !== undefined) services.requireBuild = requireBuild;
  if (archive) {
    services.archive = archive;
    services.requireBuild = true;
  }
  function store(doc: string): SessionStore<S, E, D> {
    if (!doc || typeof doc !== "string" || !doc.isWellFormed()) throw new HostError("InvalidRequest");
    return { ...services, doc };
  }
  function open<F, I extends OpenInput<F>, R>(doc: string,
    factory: F & ((input: NoInfer<I> & { store: SessionStore<S, E, D> }) => R),
    input: I & Record<Exclude<keyof I, keyof OpenInput<F>>, never>,
  ): R {
    if (!input || typeof input !== "object" || "store" in input) throw new HostError("InvalidSession");
    return factory({ ...input, store: store(doc) });
  }
  return { open, store };
}

/** Single-user scratch documents only. Persistent sessions require explicit identity and authorization. */
export function createLocalSession(options: { brain: BrainPort; sampleContext?: SessionOptions["sampleContext"] }) {
  const { brain, sampleContext = () => ({
    clockMs: String(Date.now()), seed: String(crypto.getRandomValues(new BigUint64Array(1))[0]! >> 1n),
    timeZone: "UTC", tzVersion: "2026e",
  }) } = options;
  if (typeof sampleContext !== "function") throw new HostError("InvalidSession");
  return createSession({ storage: new MemoryStorage(), brain, actor: "local", authorize: () => true,
    sampleContext: sampleContext.bind(options) });
}
