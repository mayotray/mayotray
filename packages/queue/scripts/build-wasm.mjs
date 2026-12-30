import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({ kit: "queue", artifacts: { "queue.wasm": "mayotray.queue_wasm" } });
