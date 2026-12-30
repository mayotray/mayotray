import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "commitments",
  artifacts: { "commitments.wasm": "mayotray.commitments_wasm" },
});
