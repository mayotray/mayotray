using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (services = [(name = "search", worker = (
  compatibilityDate = "2026-12-09",
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "browser.mjs", esModule = embed "browser.mjs"),
    (name = "expected.txt", text = embed "expected.txt"),
    (name = "brain.wasm", wasm = embed "brain.wasm"),
    (name = "search.wasm", wasm = embed "node_modules/@mayotray/search/dist/wasm/mayotray_search.wasm"),
  ]
))]);
