import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({ kit: "schedule", artifacts: { "schedule.wasm": "mayotray.schedule_wasm" } });
