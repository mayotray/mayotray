using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "test")],
  services = [
    (name = "disk", disk = (writable = true)),
    (name = "blobs", bucket = (path = "board-exports", localDisk = "disk")),
    (name = "r2", worker = (
      compatibilityDate = "2026-12-23",
      modules = [(name = "r2.mjs", bundled = "/workerd/r2.js")],
      bindings = [(name = "BLOBS", service = "blobs")]
    )),
    (name = "test", worker = (
      compatibilityDate = "2026-12-23",
      durableObjectStorage = (localDisk = "disk"),
      durableObjectNamespaces = [(className = "Supervisor", uniqueKey = "composed-board-supervisor", enableSql = true)],
      bindings = [
        (name = "BOARD_SUPERVISORS", durableObjectNamespace = (className = "Supervisor")),
        (name = "LOADER", workerLoader = ()),
        (name = "EXPORTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\":\"board-exports\"}")))
      ],
      modules = [
        (name = "worker.mjs", esModule = embed "worker.mjs"),
        (name = "board.txt", text = embed "board.txt"),
        (name = "sheet.wasm", wasm = embed "sheet.wasm"),
        (name = "link.wasm", wasm = embed "link.wasm")
      ]
    ))
  ]
);
