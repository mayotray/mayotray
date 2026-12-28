using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [
  (name = "disk", disk = (writable = true)),
  (name = "blobs", bucket = (path = "xlsx-cache", localDisk = "disk")),
  (name = "r2", worker = (
    compatibilityDate = "2026-12-23",
    modules = [(name = "r2.mjs", bundled = "/workerd/r2.js")],
    bindings = [(name = "BLOBS", service = "blobs")]
  )),
  (name = "xlsx", worker = (
    compatibilityDate = "2026-12-23",
    modules = [
      (name = "xlsx.mjs", esModule = embed "xlsx.mjs"),
      (name = "sheet_xlsx.wasm", wasm = embed "sheet_xlsx.wasm")
    ]
  )),
  (name = "test", worker = (
    compatibilityDate = "2026-12-23",
    durableObjectStorage = (localDisk = "disk"),
    durableObjectNamespaces = [(className = "Supervisor", uniqueKey = "sheet-supervisor", enableSql = true)],
    bindings = [
      (name = "SUPERVISOR", durableObjectNamespace = (className = "Supervisor")),
      (name = "LOADER", workerLoader = ()),
      (name = "XLSX", service = "xlsx"),
      (name = "EXPORTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\":\"exports\"}")))
    ],
    modules = [
      (name = "sheet.mjs", esModule = embed "sheet.mjs"),
      (name = "sheet-facet.txt", text = embed "sheet-facet.txt"),
      (name = "tier1_table.wasm", wasm = embed "tier1_table.wasm"),
      (name = "tier3_full.wasm", wasm = embed "tier3_full.wasm"),
      (name = "tier3_full.bin", data = embed "tier3_full.wasm"),
      (name = "build-manifest.txt", text = embed "build-manifest.txt")
    ]
  ))
]);
