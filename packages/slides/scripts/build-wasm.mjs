import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "slides",
  artifacts: {
    "mayotray_slides.wasm": "mayotray.slides_wasm",
    "mayotray_slides_pptx.wasm": "mayotray.slides.pptx_wasm",
  },
});
