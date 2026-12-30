import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "markdown",
  artifacts: { "markdown.wasm": "mayotray.markdown_wasm" },
});
