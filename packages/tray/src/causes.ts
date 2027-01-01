import { createContext } from "#context";

/** How many handler batches led to a call, and which handlers took part. */
export type Cause = { readonly depth: number; readonly chain: readonly object[]; readonly root?: { batches: number } };
const maxDepth = 16;
const maxBatches = maxDepth + 1;

export const independent: Cause = { depth: 0, chain: [] };
export const rootCause = (): Cause => ({ ...independent, root: { batches: 1 } });
const context = createContext<Cause>();

export const currentCause = () => context.getStore() ?? independent;
export const runCaused = <T>(cause: Cause, call: () => T): T => context.run(cause, call);
export const looping = (cause: Cause, handler: object) => cause.depth >= maxDepth && cause.chain.includes(handler);

export function takeBatch(cause: Cause) {
  if (!cause.depth || !cause.root) return true;
  if (cause.root.batches >= maxBatches) return false;
  cause.root.batches++;
  return true;
}

export function causedBy(cause: Cause, handler: object): Cause {
  return { root: cause.root ?? { batches: 1 }, depth: cause.depth + 1,
    chain: cause.chain.includes(handler) ? cause.chain : [...cause.chain, handler] };
}
