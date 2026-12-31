export function segment(width, height, pixels) {
  // Red has the most contrast between this blue glaze and the background.
  const silhouette = new Uint8Array(width * height)
  let left = width, right = -1
  for (let i = 0; i < silhouette.length; i++) {
    const red = pixels[4 * i]
    silhouette[i] = Math.min(255, Math.max(0, Math.round((249 - red) * 255 / 222)))
    if (silhouette[i] >= 128) {
      left = Math.min(left, i % width)
      right = Math.max(right, i % width)
    }
  }

  // Find the largest enclosed background component, excluding the outside.
  const seen = new Uint8Array(silhouette.length)
  const queue = new Int32Array(silhouette.length)
  let hole
  for (let i = 0; i < silhouette.length; i++) {
    if (seen[i] || silhouette[i] >= 128) continue
    let size = 1, exterior = false, minX = width, maxX = -1, last = i
    queue[0] = i
    seen[i] = 1
    for (let j = 0; j < size; j++) {
      const p = queue[j], x = p % width
      if (x === 0 || x === width - 1 || p < width || p >= silhouette.length - width) exterior = true
      last = Math.max(last, p)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      for (const q of [p - width, p + width, x ? p - 1 : -1, x < width - 1 ? p + 1 : -1]) {
        if (q >= 0 && q < silhouette.length && !seen[q] && silhouette[q] < 128) {
          seen[q] = 1
          queue[size++] = q
        }
      }
    }
    if (!exterior && size > (hole?.size ?? 0)) hole = {size, minX, maxX, top: Math.floor(i / width), bottom: Math.floor(last / width)}
  }
  if (!hole || hole.size < width * height * 0.001) throw new Error('No clear handle opening')
  const onRight = hole.minX + hole.maxX > left + right
  const step = onRight ? 1 : -1
  // Inset the cut slightly into the opening to leave the wall of the cup intact.
  const seam = (onRight ? hole.minX : hole.maxX) + step * Math.round((hole.maxX - hole.minX) * 0.035)
  const body = silhouette.slice()
  const handle = new Uint8Array(body.length)
  // Above the opening the silhouette narrows at the neck, then widens at the rim.
  let top = hole.top
  let narrowest = width
  for (let y = hole.top - 1; y >= 0; y--) {
    let x = onRight ? right : left
    while (x >= left && x <= right && silhouette[y * width + x] < 128) x -= step
    const reach = (x - seam) * step
    if (reach < 0 || reach > narrowest + 2) break
    if (reach <= narrowest) {
      narrowest = reach
      top = y
    }
  }
  function selectRow(y) {
    const start = y * width
    let solid = false
    for (let x = seam; x >= 0 && x < width; x += step) {
      const i = start + x
      if (silhouette[i] >= 128) solid = true
    }
    if (!solid) return false
    for (let x = seam; x >= 0 && x < width; x += step) {
      const i = start + x
      handle[i] = silhouette[i]
      body[i] = 0
    }
    return solid
  }
  for (let y = top; y <= hole.bottom; y++) selectRow(y)
  for (let y = hole.bottom + 1; y < height && selectRow(y); y++) {}
  return {body, handle}
}
