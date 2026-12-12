// Runs in the page before any of Home's code: samples the DOM every frame and stamps each change with the start of
// the next frame, by which time the frame that drew it has been painted.
(() => {
  const r = { frames: 0, firstContent: null, skeletonMs: 0, skeletonFirst: null, skeletonLast: null, rowsAt: [], longTasks: [], fcp: null, rows: 0, skeletons: 0, stale: null, staleSeen: null, sections: {}, skeletonWhere: {} }
  window.__benchResult = r
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) r.longTasks.push([Math.round(e.startTime), Math.round(e.duration)]) }).observe({ type: "longtask", buffered: true })
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "first-contentful-paint") r.fcp = Math.round(e.startTime) }).observe({ type: "paint", buffered: true })
  } catch {}
  let last = performance.now(), lastKey = "", seen = null
  const frame = (t) => {
    const at = Math.round(t)
    r.frames++
    if (seen) {
      if (seen.rows > 0 && r.firstContent === null) r.firstContent = at
      for (const kind of seen.kinds) r.sections[kind] ??= at
      if (seen.key !== lastKey) { r.rowsAt.push([at, seen.rows, seen.sk, seen.busy]); lastKey = seen.key }
      if (seen.stale && r.staleSeen === null) r.staleSeen = at
      if (seen.sk > 0) { r.skeletonMs += t - last; r.skeletonFirst ??= at; r.skeletonLast = at }
    }
    const sk = document.querySelectorAll('[data-slot="skeleton"]')
    const rows = document.querySelectorAll("[data-morph]").length
    const busy = document.querySelectorAll('[aria-busy="true"]').length
    const kinds = ["feed", "task", "event", "suggestion"].filter((kind) => document.querySelector(`[data-morph^="detail-${kind}-"]`))
    for (const el of sk) {
      const where = el.closest("[aria-label], section, aside")
      r.skeletonWhere[where?.getAttribute("aria-label") ?? where?.tagName ?? "?"] ??= at
    }
    r.stale = document.querySelector("[data-stale]")?.textContent ?? null
    seen = { rows, sk: sk.length, busy, kinds, key: `${rows}:${sk.length}:${busy}`, stale: r.stale }
    r.rows = rows
    r.skeletons = sk.length
    last = t
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
})()
