import { writeFileSync } from "node:fs"
import { withWasmWorkspace } from "../../scripts/build-wasm-shared.mjs"

await withWasmWorkspace(["mayotray.enumerable_wasm"], async ({ compile }) => {
  writeFileSync(new URL("./dist/enumerable.wasm", import.meta.url), await compile("mayotray.enumerable_wasm"))
})
