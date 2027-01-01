# Tray forecast example

One financial sheet feeds two slide decks and a memo through `@mayotray/tray`
declarative links. No per-app delivery loop.

```sh
pnpm --filter @mayotray/example-tray-forecast build
node examples/tray-forecast/dist/cli.js
```

Editing `B2` (units) or `B3` (price) updates revenue on both decks and the
doc. `B5` is `=B4/B2`; a zero divisor publishes `#DIV/0!`, blocks PPTX
export, and dead-letters the memo status until the input is fixed.
`tray.status().health` is `failed` while `#DIV/0!` is live; `publishable` is
false until the input is restored. `boardReady` checks the board and its
upstream model with `tray.canPublish("board")`. The memo revenue link
checks the source number before formatting and the output text afterward.
Handlers observe `findingRaised` and `deliveryFailed`.
