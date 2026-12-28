import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "link",
  artifacts: { "link.wasm": "mayotray.link_wasm" },
  entrypoint: "mayotray_link_run",
});
