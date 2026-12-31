import { loadEngine } from "@mayotray/host"

type Plan =
  | { op: "select"; matches: boolean[] }
  | { op: "sortBy"; keys: number[] }
  | { op: "chunkWhile"; size: number; joins: boolean[] }

type Block<T, U> = (item: T, index: number) => U
type Predicate<T> = Block<T, boolean>
type Planner = (request: Plan) => number[]

/** A bounded read of application objects. The host owns the blocks and the objects. */
export class Enumerable<T> implements Iterable<T> {
  readonly #items: T[]
  readonly #plan: Planner

  constructor(source: Iterable<T>, plan: Planner) {
    this.#plan = plan
    this.#items = []
    for (const item of source) {
      if (this.#items.length === 4096) throw new RangeError("Snapshot exceeds 4096 items")
      this.#items.push(item)
    }
  }

  [Symbol.iterator]() { return this.#items.values() }
  toArray(): T[] { return this.#items.slice() }
  count(): number { return this.#items.length }

  select(block: Predicate<T>): Enumerable<T> {
    const matches = this.#items.map((item, i) => block(item, i))
    const indices = this.#plan({ op: "select", matches })
    return new Enumerable(indices.map(i => this.#items[i]!), this.#plan)
  }

  filter = this.select

  reject(block: Predicate<T>) {
    return this.select((item, i) => !block(item, i))
  }

  find(block: Predicate<T>) { return this.#items.find(block) }
  any(block: Predicate<T>) { return this.#items.some(block) }
  all(block: Predicate<T>) { return this.#items.every(block) }

  map<U>(block: Block<T, U>): Enumerable<U> {
    return new Enumerable(this.#items.map((item, i) => block(item, i)), this.#plan)
  }

  collect = this.map

  flatMap<U>(block: Block<T, Iterable<U>>): Enumerable<U> {
    const items = this.#items
    function* expand() {
      for (const [i, item] of items.entries()) yield* block(item, i)
    }
    return new Enumerable(expand(), this.#plan)
  }

  sortBy(block: Block<T, number>): Enumerable<T> {
    const keys = this.#items.map((item, i) => block(item, i))
    if (!keys.every(Number.isSafeInteger)) throw new TypeError("sortBy requires safe integer keys")
    // The wire decoder accepts unsigned indices. Translation keeps ties and ordering intact.
    const floor = Math.min(0, ...keys)
    const offsets = keys.map(key => key - floor)
    if (!offsets.every(Number.isSafeInteger)) throw new RangeError("Sort key span exceeds safe precision")
    const order = this.#plan({ op: "sortBy", keys: offsets })
    return new Enumerable(order.map(i => this.#items[i]!), this.#plan)
  }

  chunkWhile(join: (left: T, right: T) => boolean): Enumerable<T[]> {
    const size = this.count()
    const joins = []
    for (let i = 1; i < size; i++) joins.push(join(this.#items[i - 1]!, this.#items[i]!))
    const ends = this.#plan({ op: "chunkWhile", size, joins })
    return new Enumerable(ends.map((end, i) => this.#items.slice(ends[i - 1] ?? 0, end)), this.#plan)
  }

  groupBy<K>(key: Block<T, K>): Map<K, T[]> {
    return Map.groupBy(this.#items, key)
  }

  take(n: number): Enumerable<T> {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Invalid count")
    return new Enumerable(this.#items.slice(0, n), this.#plan)
  }

  reduce<U>(initial: U, step: (result: U, item: T) => U): U {
    return this.#items.reduce((result, item) => step(result, item), initial)
  }
}

export function createEnumerable(wasm: Uint8Array) {
  const engine = loadEngine(wasm, { kit: "mayotray.enumerable" })
  function plan(request: Plan) {
    const reply = engine.run({ v: 1, ...request })
    if (!reply.ok) throw new Error(reply.code)
    return reply.value as number[]
  }
  return <T>(items: Iterable<T>) => new Enumerable(items, plan)
}
