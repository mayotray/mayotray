import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "vitest"
import { createColor } from "../dist/brand.js"
import { Sequence } from "../dist/sequence.js"

const wasm = readFileSync(new URL("../dist/color.wasm", import.meta.url))
const color = createColor(wasm)
const swatch = (role, source) => ({ role, label: role, source })
const palette = (id, page, accent) => ({
  id, swatches: [swatch("paper", page), swatch("accent", accent), swatch("ink", "#19322d")],
})
const day = palette("day", "#faf7ed", "#e68642")
const night = palette("night", "#142031", "#e68642")
const ramp = { id: "edge", space: "srgb", stops: [{ at: 0, role: "paper" }, { at: 10000, literal: "#abc" }] }

test("same query, two palettes, old result stays addressable", () => {
  const eligible = brand => brand.swatches.select(s => s.contrast >= 4.5).sortBy(s => -s.contrast)
  const first = color.resolve(day, "paper")
  const old = eligible(first)
  const second = color.resolve(night, "paper")
  assert.deepEqual(eligible(second).collect(s => s.role).toArray(), ["accent"])
  assert.deepEqual(old.map(s => s.role).toArray(), ["ink"])
  assert.equal([...old][0], [...first.swatches][2])
  assert.equal(color.contrast("#000", "#fff"), 21)
  assert.equal(color.contrast("#0000", "#fff"), 1)
  assert.equal(color.contrast("#e68642", "#faf7ed"), [...first.swatches][1].contrast)
})

test("the same chain works on clips and can project to an unrelated type", () => {
  const clips = new Sequence([{ id: "moon", frames: 72 }, { id: "cut", frames: 1 }, { id: "jelly", frames: 72 }])
  const keys = []
  const picked = clips.select(c => c.frames >= 24).sortBy(c => {
    keys.push(c.id)
    return c.frames
  })
  assert.deepEqual(keys, ["moon", "jelly"])
  assert.deepEqual(picked.map(c => c.frames / 24).collect(seconds => seconds * 100).toArray(), [300, 300])
  assert.deepEqual([...picked], [[...clips][0], [...clips][2]])
})

test("reopen one gradient and bind it to either palette", () => {
  const saved = JSON.stringify(ramp)
  const sample = p => color.resolve(p, "paper", JSON.parse(saved), [10000, 0]).samples.map(s => s.color.hex).toArray()
  assert.deepEqual(sample(day), ["#aabbcc", "#faf7ed"])
  assert.deepEqual(sample(night), ["#aabbcc", "#142031"])
})

test("interpolation, transparent stop, repeated position and clipping", () => {
  const mid = (space, left, right) => {
    const stops = [{ at: 0, literal: left }, { at: 10000, literal: right }]
    return [...color.resolve(day, "paper", { ...ramp, space, stops }, [5000]).samples][0].color.hex
  }
  assert.equal(mid("srgb", "#000", "#fff"), "#808080")
  assert.equal(mid("linearSrgb", "#000", "#fff"), "#bcbcbc")
  assert.equal(mid("srgb", "#ff000000", "#00f"), "#0000ff80")
  const stops = [{ at: 5000, literal: "#000" }, { at: 5000, literal: "#fff" }]
  const result = color.resolve(day, "paper", { ...ramp, stops }, [4999, 5000, 5001])
  assert.deepEqual(result.samples.map(s => s.color.hex).toArray(), ["#000000", "#ffffff", "#ffffff"])
  const p3 = { id: "p3", swatches: [swatch("paper", "#fff"), { ...swatch("fire", "#f00"), profile: "displayP3" }] }
  assert.equal([...color.resolve(p3, "paper").swatches][1].clipped, true)
})

test("bad bindings fail the whole read", () => {
  assert.throws(() => color.resolve(day, "unknown"), /MissingRole/)
  assert.throws(() => color.resolve({ ...day, swatches: [...day.swatches, day.swatches[0]] }, "paper"), /DuplicateRole/)
  assert.throws(() => color.resolve(day, "paper", ramp, [10001]), /InvalidGradient/)
  assert.throws(() => color.resolve(day, "paper", undefined, [1]), /InvalidGradient/)
  assert.throws(() => color.resolve(day, "paper", { ...ramp, stops: [{ at: 0, role: "ink", literal: "#fff" }, ramp.stops[1]] }), /InvalidGradient/)
  assert.throws(() => color.contrast("invalid", "#fff"), /InvalidColor/)
  assert.throws(() => color.contrast("#fff", "#0008"), /TranslucentBackground/)
})

test("a role survives a palette swap even if its contrast selection changes", () => {
  const brand = color.resolve(day, "paper")
  const accent = brand.swatches.select(s => s.role === "accent")
  const roles = new Set(accent.map(s => s.role))
  const onNight = color.resolve(night, "paper").swatches.select(s => roles.has(s.role))
  assert.equal(accent.select(s => s.contrast >= 4.5).toArray().length, 0)
  assert.equal(onNight.select(s => s.contrast >= 4.5).toArray().length, 1)
  assert.equal([...onNight][0].hex, [...accent][0].hex)
})
