# mayotray.workflow

Pure Blood workflow policy and audit replay. `validate_blueprint` checks forward reachability and reverse reachability from all exits using `graph`. `init`, `apply`, `fork`, `transition` and `validate` operate on snapshots; `check_slas` uses explicit Unix milliseconds and `mayotray.calendar` weekdays. A transition ID resolves to a single immutable edge. Replaying each instance's ordered events verifies the state, entry time and approval status.

`mayotray.workflow_wasm` exposes `mayotray_run` via `mayotray.abi`. The SDK's isolated build adds memory export only for the release Wasm link. Run `blood pkg fetch && blood check && blood lint && blood test` from the workspace, then `pnpm build` and `pnpm --filter @mayotray/workflow test:packed` for offline consumer verification.
