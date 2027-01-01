import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "palette",
  artifacts: { "mayotray_palette.wasm": "mayotray.palette_wasm" },
});
