let watch: IntersectionObserver | undefined
/** Marks what is scrolled out of view with `data-out`, so what moves without end can rest there: `ref={outOfView}`. */
export const outOfView = (el: Element | null) => {
  if (!el || typeof IntersectionObserver === "undefined") return
  const seen = watch ??= new IntersectionObserver((all) => all.forEach((one) => one.target.toggleAttribute("data-out", !one.isIntersecting)))
  seen.observe(el)
  return () => seen.unobserve(el)
}
