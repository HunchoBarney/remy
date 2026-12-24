// Runs in the page before React, with --renders: counts commits and the components each one drew again, the way React
// DevTools does. Walking the tree costs time, so bench/load.mjs leaves this out of runs that measure time.
(() => {
  const PERFORMED_WORK = 1
  const R = { commits: 0, components: 0, by: {} }
  window.__renders = R
  const name = (type) => (typeof type === "function" ? type.displayName || type.name : type?.render?.name || type?.type?.name) || "?"
  const walk = (next, prev) => {
    if ((next.tag === 0 || next.tag === 1 || next.tag === 11 || next.tag === 14 || next.tag === 15) && (!prev || next.flags & PERFORMED_WORK)) {
      R.components++
      const n = name(next.type)
      R.by[n] = (R.by[n] ?? 0) + 1
    }
    if (prev && next.child === prev.child) return
    for (let child = next.child; child; child = child.sibling) if (!prev || child !== child.alternate || !child.alternate) walk(child, prev ? child.alternate : null)
  }
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(), supportsFiber: true, inject: () => 1, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id, root) { R.commits++; walk(root.current, root.current.alternate) },
  }
})()
