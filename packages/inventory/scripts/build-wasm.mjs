import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "inventory",
  artifacts: { "inventory.wasm": "mayotray.inventory_wasm" },
});
