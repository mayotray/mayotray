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
