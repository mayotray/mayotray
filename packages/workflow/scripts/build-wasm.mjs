import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "workflow",
  artifacts: { "workflow.wasm": "mayotray.workflow_wasm" },
});
