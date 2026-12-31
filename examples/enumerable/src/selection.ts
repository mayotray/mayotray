import type { createEnumerable, Enumerable } from "./enumerable.js"

export type Revision = { engine: string; tx: string; digest: string }
export type Source = { doc: string; revision: Revision }
export type Selection<R> = {
  schema: "mayotray.selection/1"
  source: Source
  name: string
  parent: string | null
  refs: R[]
}

/** Experimental snapshot format. The adapter validates domain references on both paths. */
export function selections<T, R>(
  enumerate: ReturnType<typeof createEnumerable>,
  source: Source,
  adapter: { reference(item: T): R; resolve(ref: R): T },
) {
  function open(snapshot: Selection<R>): Enumerable<T> {
    const revision = snapshot.source.revision
    if (snapshot.schema !== "mayotray.selection/1" || !snapshot.name.trim() ||
        !Array.isArray(snapshot.refs) || snapshot.refs.length > 4096) {
      throw new Error("InvalidSelection")
    }
    if (snapshot.source.doc !== source.doc || revision.engine !== source.revision.engine ||
        revision.digest !== source.revision.digest || revision.tx !== source.revision.tx) {
      throw new Error("StaleSelection")
    }
    return enumerate(snapshot.refs.map(ref => adapter.resolve(ref)))
  }

  function save(name: string, items: Enumerable<T>, parent: string | null = null): Selection<R> {
    if (!name.trim() || name === parent) throw new Error("InvalidName")
    const refs = items.map(item => adapter.reference(item)).toArray()
    const snapshot: Selection<R> = {
      schema: "mayotray.selection/1", source: structuredClone(source), name, parent, refs: structuredClone(refs),
    }
    open(snapshot)
    return snapshot
  }

  return { open, save }
}
