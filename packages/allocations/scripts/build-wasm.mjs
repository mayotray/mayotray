import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "allocations",
  artifacts: { "allocations.wasm": "mayotray.allocations_wasm" },
});
