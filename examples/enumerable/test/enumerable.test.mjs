import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "vitest"
import { createEnumerable } from "../dist/enumerable.js"
import { selections } from "../dist/selection.js"
import { doubleExposure } from "../agent.mjs"

const bytes = readFileSync(new URL("../dist/enumerable.wasm", import.meta.url))
const enumerate = createEnumerable(bytes)
const { parent: role, clips, fps } = JSON.parse(readFileSync(new URL("../night-shift.json", import.meta.url)))
const source = role.source
const intervals = {
  reference: ({ start, end }) => ({ start, end }),
  resolve({ start, end }) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > 240) {
      throw Error("InvalidRange")
    }
    return { start, end }
  },
}
const store = selections(enumerate, source, intervals)
test("selection of a selection reopens with a new engine and no agent callback", () => {
  const { result, matches } = doubleExposure(store.open(role), { clips, fps })
  assert.equal(matches.count(), 24)
  const child = store.save("Double exposure", result, role.name)
  assert.equal(child.parent, role.name)
  const restored = selections(createEnumerable(bytes), source, intervals).open(JSON.parse(JSON.stringify(child)))
  assert.deepEqual(restored.toArray(), [{ start: 120, end: 144 }])
  assert.equal(restored.reduce(0, (n, range) => n + range.end - range.start), 24)
  assert.deepEqual(role.refs, [{ start: 0, end: 240 }])
})

test("the supplied block controls membership, continuity and ranking", () => {
  const extra = [{ start: 50, end: 62, actor: "moon" }, { start: 80, end: 91, actor: "moon" }]
  const { result } = doubleExposure(store.open(role), { clips: [...clips, ...extra], fps })
  assert.deepEqual(result.toArray(), [{ start: 120, end: 144 }, { start: 50, end: 62 }])
  assert.equal(doubleExposure(store.open(role), { clips: clips.slice(0, 3), fps }).result.count(), 0)
  assert.equal(doubleExposure(store.open(role), { clips, fps, minimum: 25 }).result.count(), 0)
})

test("reject stale revisions, invalid addresses and invalid names", () => {
  const newer = { ...source, revision: { ...source.revision, digest: "b".repeat(64) } }
  assert.throws(() => selections(enumerate, newer, intervals).open(role), /StaleSelection/)
  assert.throws(() => store.open({ ...role, refs: [{ start: 3, end: 241 }] }), /InvalidRange/)
  assert.throws(() => store.save(" ", enumerate([])), /InvalidName/)
  assert.throws(() => store.save("self", enumerate([]), "self"), /InvalidName/)
  assert.equal(store.open(store.save("empty", enumerate([]))).count(), 0)
})

test("Sheet-like values preserve cell identity and stable ties", () => {
  const cells = [{ id: "D4", cost: 2 }, { id: "B3", cost: 4 }, { id: "F2", cost: 2 }]
  let calls = 0
  const sorted = enumerate(cells).sortBy(c => { calls++; return -c.cost })
  assert.equal(calls, 3)
  assert.deepEqual(sorted.collect(c => c.id).toArray(), ["B3", "D4", "F2"])
  assert.equal(sorted.select(c => c.cost === 2).find(() => true), cells[0])
  assert.deepEqual([...sorted.groupBy(c => c.cost).keys()], [4, 2])
  assert.deepEqual(sorted.reject(c => c.cost === 2).take(1).toArray(), [cells[1]])
})

test("bounded and empty snapshots, gaps, callback failures and key precision", () => {
  assert.deepEqual(enumerate([]).chunkWhile(() => true).toArray(), [])
  assert.deepEqual(enumerate([1, 2, 5]).chunkWhile((a, b) => b === a + 1).toArray(), [[1, 2], [5]])
  assert.throws(() => enumerate([1]).select(() => { throw Error("block failed") }), /block failed/)
  assert.throws(() => enumerate([1]).sortBy(() => 0.5), TypeError)
  assert.throws(() => enumerate([-1, Number.MAX_SAFE_INTEGER]).sortBy(x => x), RangeError)
  assert.throws(() => enumerate([0]).flatMap(() => Array(4097)), RangeError)
  assert.equal(enumerate(Array(4096).fill(1)).select(Boolean).count(), 4096)
})
