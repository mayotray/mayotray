// Agent task: Find consecutive frames with both credits in the saved lunar role.
// Keep runs at least the requested length. Rank longest first.
export function doubleExposure(role, { clips, fps, minimum = fps / 2 }) {
  const frames = role.flatMap(({ start, end }) =>
    Array.from({ length: end - start }, (_, i) => start + i)
  )

  const matches = frames.select(frame => {
    const actors = new Set()
    for (const clip of clips) {
      if (clip.start <= frame && frame < clip.end) actors.add(clip.actor)
    }
    return actors.has("moon") && actors.has("jelly")
  })

  const runs = matches.chunkWhile((a, b) => b === a + 1)
  const held = runs.select(run => run.length >= minimum)
  const result = held.sortBy(run => -run.length)
    .map(run => ({ start: run[0], end: run.at(-1) + 1 }))

  return { frames, matches, runs, result }
}
