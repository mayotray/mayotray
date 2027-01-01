import type { AuthorizationContext, CommitGuard, Doc, Proposal, Revision, StorageAdapter } from "@mayotray/host";
import { TrayError } from "./error.js";
import type { DurableEngine, HostApply } from "./types.js";

export function fencedStore(storage: StorageAdapter, version: () => number) {
  const guards = new Map<string, CommitGuard>();
  function commit(doc: Doc, proposal: Proposal) {
    return storage.commit(doc, proposal, guards.get(proposal.receipt.requestId));
  }
  const adapter = new Proxy(storage, {
    get(target, key) {
      if (key === "commit") return commit;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  async function apply(host: DurableEngine, command: HostApply, expected: number, heads: Map<Doc, Revision>,
    attribution?: AuthorizationContext) {
    if (!storage.supportsCommitGuard) throw new TrayError("CommitGuardUnavailable");
    if (version() !== expected) throw new TrayError("CoordinatorConflict");
    guards.set(command.requestId, head => {
      if (version() !== expected) return false;
      for (const [doc, pin] of heads) {
        const current = head(doc);
        if (current?.tx !== pin.tx || current.digest !== pin.digest || current.engine !== pin.engine) return false;
      }
      return true;
    });
    try {
      return await host.apply(command, attribution);
    } finally {
      guards.delete(command.requestId);
    }
  }
  return { adapter, apply };
}

type HostLike = {
  create(input: { requestId: string }): Promise<string>;
  apply(input: HostApply, attribution?: AuthorizationContext): Promise<string>;
  head(): Promise<Awaited<ReturnType<DurableEngine["head"]>>>;
  pin(at?: Parameters<DurableEngine["pin"]>[0]): ReturnType<DurableEngine["pin"]>;
  read(input?: { at?: Parameters<DurableEngine["pin"]>[0] }): ReturnType<DurableEngine["read"]>;
  changesSince(input: { tx: string }): ReturnType<DurableEngine["changesSince"]>;
  subscribe: DurableEngine["subscribe"];
};

export function asDurable(host: HostLike): DurableEngine {
  return {
    create: input => host.create(input),
    apply: (input, attribution) => host.apply(input as never, attribution),
    head: () => host.head(),
    pin: at => at === undefined ? host.pin() : host.pin(at),
    read: input => input?.at === undefined ? host.read() : host.read({ at: input.at }),
    changesSince: input => host.changesSince(input),
    subscribe: (doc, options, listener) => host.subscribe(doc, options, listener),
  };
}
