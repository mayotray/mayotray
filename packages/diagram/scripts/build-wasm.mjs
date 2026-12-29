import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "diagram",
  artifacts: { "diagram.wasm": "mayotray.diagram_wasm" },
  brotli: true,
});
