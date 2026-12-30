import { performance } from "node:perf_hooks";
import { createCommitments } from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";

const kit = createCommitments({ wasm: loadCommitmentsWasm() });
const { stress } = await import("./stress.ts");
const samples = [];
for (let i = 0; i < 6; i++) {
  const start = performance.now();
  const result = stress(kit);
  const elapsed = performance.now() - start;
  if (i) samples.push(elapsed);
  if (result.balances.flat().length !== 1000 || result.exposure.length !== 2) throw new Error("Missing balances");
}
samples.sort((a, b) => a - b);
console.log(`1,000 lines, 2 currencies, 18 edits + exposure + both position reads: median ${samples[2].toFixed(1)} ms (5 warm runs)`);
