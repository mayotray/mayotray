// One snapshot per read. Ordering and membership keep the app's item references.
export class Sequence<T> implements Iterable<T> {
  readonly #items: T[]

  constructor(items: Iterable<T>) {
    this.#items = Array.from(items)
  }

  [Symbol.iterator]() {
    return this.#items.values()
  }

  select(predicate: (item: T) => boolean): Sequence<T> {
    return new Sequence(this.#items.filter(item => predicate(item)))
  }

  sortBy<K extends string | number>(key: (item: T) => K): Sequence<T> {
    const rows = this.#items.map(item => ({ item, key: key(item) }))
    rows.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    return new Sequence(rows.map(row => row.item))
  }

  map<U>(project: (item: T) => U): Sequence<U> {
    return new Sequence(this.#items.map(item => project(item)))
  }

  collect = this.map

  toArray(): T[] {
    return this.#items.slice()
  }
}
