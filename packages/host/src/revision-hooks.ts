import { HostError, isRevision } from "./brain.js";
import { canonical } from "./canonical.js";
import { sha256 } from "./history.js";
import type { Doc, Revision } from "./types.js";
import type { EngineReply, WasmEngine } from "./wasm.js";

export async function runRevisionHooks<S extends { engine: string; tx: string }>(engine: WasmEngine, input: {
  revision: Readonly<Revision>;
  sourceDoc: Doc;
  state: S;
  diff: unknown;
}): Promise<{ op: string; response: EngineReply }[]> {
  if (!("hooks" in engine.info)) return [];
  const hooks = engine.info.hooks.filter(({ phase }) => phase === "revision-stamped");
  if (hooks.length === 0) return [];
  const { revision, sourceDoc, state, diff } = JSON.parse(canonical(input)) as typeof input;
  if (!isRevision(revision) || typeof sourceDoc !== "string" || sourceDoc.length === 0 ||
      !state || state.engine !== revision.engine || state.tx !== revision.tx ||
      await sha256(canonical(state)) !== revision.digest) {
    throw new HostError("InvalidRequest");
  }
  return hooks.map(({ op }) => ({
    op,
    response: engine.run({ v: 1, op, sourceDoc, revision, state, diff }),
  }));
}
