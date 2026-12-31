import { loadEngine } from "@mayotray/host"
import { Sequence } from "./sequence.js"

export type Swatch = {
  role: string
  label: string
  source: string
  profile?: "srgb" | "displayP3"
}
export type Palette = { id: string; swatches: Swatch[] }
export type Stop = { at: number } & ({ role: string; literal?: never } | { literal: string; role?: never })
export type Gradient = { id: string; space: "srgb" | "linearSrgb"; stops: Stop[] }
type Color = { hex: string; clipped: boolean; contrastMicros: number }
type Theme = {
  id: string
  swatches: { role: string; label: string; color: Color }[]
  samples: { at: number; color: Color }[]
}

export function createColor(wasm: Uint8Array) {
  const engine = loadEngine(wasm, { kit: "mayotray.color" })

  function run<T>(request: { op: string; [key: string]: unknown }): T {
    const reply = engine.run({ ...request, v: 1 })
    if (!reply.ok) throw new Error(reply.code)
    return reply.value as T
  }

  return {
    contrast(foreground: string, background: string) {
      return run<number>({ op: "contrast", foreground, background }) / 1_000_000
    },

    resolve(palette: Palette, paper: string, gradient?: Gradient, positions: number[] = []) {
      const theme = run<Theme>({ op: "resolve", palette, paper, ...(gradient && { gradient }), positions })
      const swatches = new Sequence(theme.swatches.map(({ role, label, color }) =>
        Object.freeze({ role, label, ...color, contrast: color.contrastMicros / 1_000_000 })
      ))
      return { id: theme.id, swatches, samples: new Sequence(theme.samples) }
    },
  }
}
