// Runs in the page before any of Home's code: how it feels in use. Frame gaps while something is going on, the time
// from each key or click to the frame that shows it (Event Timing), and tasks over 50 ms.
(() => {
  const F = { on: false, gaps: [], events: new Map(), long: [] }
  window.__feel = F
  try { new PerformanceObserver((l) => { if (F.on) for (const e of l.getEntries()) if (e.interactionId) F.events.set(e.interactionId, Math.max(F.events.get(e.interactionId) ?? 0, e.duration)) }).observe({ type: "event", durationThreshold: 16 }) } catch {}
  try { new PerformanceObserver((l) => { if (F.on) for (const e of l.getEntries()) F.long.push(e.duration) }).observe({ type: "longtask" }) } catch {}
  const raf = window.requestAnimationFrame.bind(window)
  F.start = () => {
    F.gaps = []; F.events.clear(); F.long = []; F.on = true
    let last
    const frame = (t) => { if (!F.on) return; if (last !== undefined) F.gaps.push(t - last); last = t; raf(frame) }
    raf(frame)
  }
  F.stop = () => {
    F.on = false
    const at = (list, q) => { const v = [...list].sort((a, b) => a - b); return v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(v.length * q))]) : 0 }
    const over = F.gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap / (1000 / 60)) - 1), 0)
    return {
      frames: F.gaps.length, dropped: over, droppedPct: +(100 * over / Math.max(1, over + F.gaps.length)).toFixed(1), worstGapMs: at(F.gaps, 1),
      slowPresses: F.events.size, pressP95Ms: at(F.events.values(), 0.95), pressMaxMs: at(F.events.values(), 1), longTasks: F.long.length, longestTaskMs: at(F.long, 1),
    }
  }
})()
