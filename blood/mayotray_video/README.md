# mayotray.video

Pure `caps: []` timeline primitive for Blood 0.0.26. The public `init`, `apply`, `validate`, `fork`, `transition`, `map_time`, `affected_ranges`, `sample_curve` and `compile` functions operate on explicit inputs. `dispatch` serves ABI v1; the `mayotray.video_wasm` wrapper exports `mayotray_run`.

Time uses 35,280,000 ticks per second. Reduced playback rates must preserve integer edit endpoints. The compiler uses Blood's `rational` package for exact projections and only rounds absolute positions on an output clock. See the [SDK example and limits](../../packages/video/README.md). Only asset digests and metadata enter the engine. Storage, media verification, hashing and rendering belong to the host.
