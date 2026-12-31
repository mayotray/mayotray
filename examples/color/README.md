# Color and collection queries

This private example loads the stateless mayotray.color Wasm engine through @mayotray/host.
The caller owns a library of palettes and gradients. A palette ID identifies a variant.
A role identifies a slot across variants in that library. Labels can change independently.

## Run

Use the [workspace toolchain](../../docs/WASM_PROVENANCE.md).

1. Run `pnpm install --frozen-lockfile` from the workspace root.
2. Run `blood pkg fetch`.
3. Run `pnpm --filter @mayotray/host build`.
4. Run `pnpm --filter @mayotray/example-color build`.
5. Run `pnpm --filter @mayotray/example-color test`.

## Bind once, read twice

```js
import { readFileSync } from "node:fs"
import { createColor } from "./dist/brand.js"

const color = createColor(readFileSync("./dist/color.wasm"))
const palette = (id, source) => ({
  id, swatches: [
    { role: "paper", label: "Page", source },
    { role: "moon", label: "Copper", source: "#e68642" },
  ],
})
const gradient = {
  id: "sky", space: "linearSrgb",
  stops: [{ at: 0, role: "paper" }, { at: 10000, literal: "#9573ce" }],
}
const readable = brand => brand.swatches
  .select(s => s.contrast >= 4.5)
  .sortBy(s => -s.contrast)
  .map(s => s.role)
  .toArray()

const day = color.resolve(palette("day", "#faf7ed"), "paper", gradient, [0, 5000, 10000])
const night = color.resolve(palette("night", "#142031"), "paper", gradient, [0, 5000, 10000])
console.log(readable(day), readable(night)) // [], ["moon"]
console.log(color.contrast("#000", "#fff")) // 21
```

The same Moon passes on one background. The first stop follows Paper. The last keeps its literal.
The host can save the gradient as JSON. Reopening it requires the referenced roles.
A missing or duplicate role fails the read.

## What travels between apps?

`Sequence<T>` takes an iterable snapshot. Each app supplies its own items.
`select` and stable `sortBy` preserve object references. `map` and its alias `collect` can change the item type.
The query runs locally. The Wasm boundary carries data. The example tests also use clips with frame counts.

An agent can send an array of roles to a consumer and look them up again in another palette.
A frozen color requires the resolved hex value. A live rule requires the host to run the query again.
Callbacks stay in the calling process. Persisted predicates, revision tracking and Link subscriptions need a separate contract.

## Color boundaries

- Up to 256 swatches. Opaque background role. Hex, named colors, RGB and OKLCH through Blood's color parser.
- Display P3 hex input. Export in 8-bit sRGB. The clipped flag reports P3 conversion loss.
- Contrast uses exported colors and linear-light alpha compositing. Compare before display rounding.
- Gradients have 2–64 ordered stops. Positions use 0–10000. Later stops win ties.
- Sample up to 1024 positions in request order. Interpolation uses premultiplied alpha in sRGB or linear sRGB.
- The rendering app owns geometry, text sizing and placement.
