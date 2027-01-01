import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "timetravel",
  artifacts: { "mayotray_timetravel.wasm": "mayotray.timetravel_wasm" },
});
