import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "pipeline",
  artifacts: { "mayotray_pipeline.wasm": "mayotray.pipeline_wasm" },
});
