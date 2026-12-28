import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "config",
  artifacts: { "mayotray_config.wasm": "mayotray.config_wasm" },
});
