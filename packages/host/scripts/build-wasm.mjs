import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  artifacts: {
    "table.wasm": "mayotray.table_wasm",
    "facts.wasm": "mayotray.facts_wasm",
    "calendar.wasm": "mayotray.calendar_wasm",
  },
});
