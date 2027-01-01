import { createContext } from "#context";

/** How many handler batches led to a call, and which handlers took part. */
export type Cause = { readonly depth: number; readonly chain: readonly object[] };
const maxDepth = 16;

export const independent: Cause = { depth: 0, chain: [] };
const context = createContext<Cause>();

export const currentCause = () => context.getStore() ?? independent;
export const runCaused = <T>(cause: Cause, call: () => T): T => context.run(cause, call);
export const looping = (cause: Cause, handler: object) => cause.depth >= maxDepth && cause.chain.includes(handler);

export function causedBy(cause: Cause, handler: object): Cause {
  return { depth: cause.depth + 1, chain: cause.chain.includes(handler) ? cause.chain : [...cause.chain, handler] };
}
