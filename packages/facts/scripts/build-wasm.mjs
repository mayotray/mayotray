import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "facts",
  artifacts: { "facts.wasm": "mayotray.facts_wasm" },
});
