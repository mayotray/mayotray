import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "history",
  artifacts: { "mayotray_history.wasm": "mayotray.history_wasm" },
});
