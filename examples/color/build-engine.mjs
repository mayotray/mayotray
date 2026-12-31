import { writeFileSync } from "node:fs"
import { withWasmWorkspace } from "../../scripts/build-wasm-shared.mjs"

await withWasmWorkspace(["mayotray.color_wasm"], async ({ compile }) => {
  writeFileSync(new URL("./dist/color.wasm", import.meta.url), await compile("mayotray.color_wasm"))
})
