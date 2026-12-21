// Runs in the page before any of Home's code: counts every timer, animation frame and idle callback Home runs, so a
// window of the resource benchmark can say what woke the page and from where. bench/load.mjs reads window.__load.
// "Hidden" is emulated: document.hidden, visibilityState and hasFocus() report a hidden, unfocused window, and
// animation frames are held while hidden, as WebKit does for a minimized or occluded WKWebView. Timers keep firing.
(() => {
  const L = { hidden: false, focused: true, fired: { timeout: 0, interval: 0, raf: 0, idle: 0 }, by: {} }
  window.__load = L
  // The stand-in brain runs in this page too: bench/brain.ts does its work inside quietly() and hands messages to Home
  // inside loudly(), so only Home's own timers count. A timer set quietly fires quietly, so the brain's chains stay out.
  let quiet = 0
  L.quietly = (fn) => { quiet++; try { return fn() } finally { quiet-- } }
  L.loudly = (fn) => { const was = quiet; quiet = 0; try { return fn() } finally { quiet = was } }
  const key = (kind, fn) => kind + " " + String(typeof fn === "function" ? fn : "string").replace(/\s+/g, " ").slice(0, 90)
  const count = (kind, fn) => { L.fired[kind]++; const k = key(kind, fn); L.by[k] = (L.by[k] ?? 0) + 1 }
  const st = window.setTimeout, si = window.setInterval, raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame
  const wrap = (kind, fn) => {
    if (typeof fn !== "function") return fn
    if (quiet) return function (...b) { return L.quietly(() => fn.apply(this, b)) }
    return function (...b) { count(kind, fn); return fn.apply(this, b) }
  }
  window.setTimeout = function (fn, ms, ...a) { return st.call(window, wrap("timeout", fn), ms, ...a) }
  window.setInterval = function (fn, ms, ...a) { return si.call(window, wrap("interval", fn), ms, ...a) }
  const held = new Map()
  let seq = 0
  window.requestAnimationFrame = function (fn) {
    if (L.hidden) { const id = -(++seq); held.set(id, fn); return id }
    return raf.call(window, (t) => { count("raf", fn); fn(t) })
  }
  window.cancelAnimationFrame = function (id) { if (id < 0) held.delete(id); else caf.call(window, id) }
  if (window.requestIdleCallback) {
    const ric = window.requestIdleCallback
    window.requestIdleCallback = function (fn, o) { return ric.call(window, (d) => { count("idle", fn); fn(d) }, o) }
  }
  const proto = Document.prototype
  const visible = Object.getOwnPropertyDescriptor(proto, "visibilityState"), hidden = Object.getOwnPropertyDescriptor(proto, "hidden"), focus = proto.hasFocus
  Object.defineProperty(proto, "visibilityState", { configurable: true, get() { return L.hidden ? "hidden" : visible.get.call(this) } })
  Object.defineProperty(proto, "hidden", { configurable: true, get() { return L.hidden || hidden.get.call(this) } })
  proto.hasFocus = function () { return L.focused && !L.hidden && focus.call(this) }
  L.set = (state) => {
    const wasHidden = L.hidden, wasFocused = L.focused
    L.hidden = state === "hidden"
    L.focused = state === "focused"
    if (wasFocused && !L.focused) window.dispatchEvent(new FocusEvent("blur"))
    if (wasHidden !== L.hidden) document.dispatchEvent(new Event("visibilitychange"))
    if (!wasFocused && L.focused) window.dispatchEvent(new FocusEvent("focus"))
    if (!L.hidden && held.size) { const fns = [...held.values()]; held.clear(); fns.forEach((fn) => window.requestAnimationFrame(fn)) }
  }
  L.reset = () => { for (const k in L.fired) L.fired[k] = 0; L.by = {} }
  L.read = () => {
    const anims = document.getAnimations().filter((a) => a.playState === "running")
    const infinite = anims.filter((a) => a.effect?.getTiming?.().iterations === Infinity)
    const name = (a) => a.animationName ?? (a.effect?.target?.getAttribute?.("class") ?? a.effect?.target?.tagName ?? "?").split(" ").slice(0, 3).join(" ")
    const top = Object.entries(L.by).sort((a, b) => b[1] - a[1]).slice(0, 8)
    return { fired: { ...L.fired }, heldRaf: held.size, running: anims.length, infinite: infinite.length, infiniteNames: [...new Set(infinite.map(name))].slice(0, 8), top, nodes: document.getElementsByTagName("*").length }
  }
})()
