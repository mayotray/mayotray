import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "plan",
  artifacts: { "plan.wasm": "mayotray.plan_wasm" },
});
