import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "search",
  artifacts: { "mayotray_search.wasm": "mayotray.search_wasm" },
});
