import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "policy",
  artifacts: { "mayotray_policy.wasm": "mayotray.policy_wasm" },
});
