import { createWasmBrainPort, EngineError, loadEngine, resolveBuild, type BrainPort } from "@mayotray/host";

export type { BrainPort, BrainRevision } from "@mayotray/host";

export const brainWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_brain.wasm", import.meta.url); } catch { return undefined; }
})();
export type BrainOptions = { wasm: WebAssembly.Module | BufferSource };

export function createBrain({ wasm }: BrainOptions): Required<BrainPort> {
  const module = resolveBuild(wasm);
  const { info } = loadEngine(module, { kit: "mayotray.brain" });
  const brain = createWasmBrainPort(module);
  if (!Object.keys(brain).every(op => info.capabilities.includes(`brain.${op}`))) {
    throw new EngineError("EngineProtocol");
  }
  return brain;
}
