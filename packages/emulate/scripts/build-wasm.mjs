import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "emulate",
  artifacts: { "mayotray_emulate.wasm": "mayotray.emulate_wasm" },
});
