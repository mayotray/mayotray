import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "reconcile",
  artifacts: { "reconcile.wasm": "mayotray.reconcile_wasm" },
});
