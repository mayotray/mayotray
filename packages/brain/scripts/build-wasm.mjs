import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "brain",
  artifacts: { "mayotray_brain.wasm": "mayotray.brain_wasm" },
});
