import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "graph",
  artifacts: { "graph.wasm": "mayotray.graph_wasm" },
  brotli: true,
});
