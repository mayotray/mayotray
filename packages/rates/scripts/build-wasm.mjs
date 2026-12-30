import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "rates",
  artifacts: { "rates.wasm": "mayotray.rates_wasm" },
});
