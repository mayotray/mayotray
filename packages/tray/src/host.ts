import type { DurableEngine, HostApply } from "./types.js";

type HostLike = {
  create(input: { requestId: string }): Promise<string>;
  apply(input: HostApply): Promise<string>;
  head(): Promise<Awaited<ReturnType<DurableEngine["head"]>>>;
  pin(at?: Parameters<DurableEngine["pin"]>[0]): ReturnType<DurableEngine["pin"]>;
  read(input?: { at?: Parameters<DurableEngine["pin"]>[0] }): ReturnType<DurableEngine["read"]>;
  changesSince(input: { tx: string }): ReturnType<DurableEngine["changesSince"]>;
  subscribe: DurableEngine["subscribe"];
};

export function asDurable(host: HostLike): DurableEngine {
  return {
    create: input => host.create(input),
    apply: input => host.apply(input as never),
    head: () => host.head(),
    pin: at => at === undefined ? host.pin() : host.pin(at),
    read: input => input?.at === undefined ? host.read() : host.read({ at: input.at }),
    changesSince: input => host.changesSince(input),
    subscribe: (doc, options, listener) => host.subscribe(doc, options, listener),
  };
}
