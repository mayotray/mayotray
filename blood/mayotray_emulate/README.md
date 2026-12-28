# mayotray.emulate

This primitive evaluates one declarative REST request, inbound webhook, delivery result, Link binding or forward reset at a time. `init` validates the service definitions and seed. `apply` checks the base transaction, works on a detached world and returns the HTTP response, outbox delta, sparse Link changes and trace. `preview` runs the same path and audits the candidate. On HTTP refusal or cache hit the prior snapshot and transaction are unchanged. A different blueprint requires a new document.

The pure Blood engine uses `mayotray.abi` for framing and `mayotray.link` for lossless scalars. The companion Wasm package exports `mayotray_run`. No grants are required: the host supplies the clock, authenticates inbound facts, stores history, signs delivery intents and controls egress. Only mock labels and opaque signing handles belong here.

See the [SDK examples and authoring guide](../../packages/emulate/README.md) and [offline transport swap](../../examples/emulate-live-swap/README.md).
