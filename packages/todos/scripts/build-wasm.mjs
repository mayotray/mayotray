import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "todos",
  artifacts: { "todos.wasm": "mayotray.todos_wasm" },
});
