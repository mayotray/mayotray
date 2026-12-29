import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "video",
  artifacts: { "video.wasm": "mayotray.video_wasm" },
  brotli: true,
});
