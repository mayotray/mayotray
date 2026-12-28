# mayotray.pipeline

Pure Blood DAG execution (`caps: []`). `start_run` settles local nodes and returns a run with pending commands. `advance` validates the run against its trigger and ordered result log before accepting one completion. `apply` batches the same operations against a snapshot with optimistic `baseTx`, sparse Link invalidations and no ambient effects. `audit`, `trace` and `impact` operate on detached snapshots; apply mock results to a copy for dry runs.

Graph topology and Tarjan components use Blood's `graph` package. The scalar boundary uses `mayotray.link` and framing uses `mayotray.abi`. The standalone wrapper exports `mayotray_run`; storage, time, dispatch, credentials, and exchange codecs live outside the guest. See the [SDK routing contract and worked example](../../packages/pipeline/README.md).
