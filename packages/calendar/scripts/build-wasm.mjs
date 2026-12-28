import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "calendar",
  artifacts: { "calendar.wasm": "mayotray.calendar_wasm" },
  brotli: true,
});
