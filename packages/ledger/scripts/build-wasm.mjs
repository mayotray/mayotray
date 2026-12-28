import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "ledger",
  artifacts: { "ledger.wasm": "mayotray.ledger_wasm" },
});
