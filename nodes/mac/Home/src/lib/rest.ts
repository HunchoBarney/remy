const seen = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) target.toggleAttribute("data-away", !isIntersecting)
})

/** Marks an element `data-away` while it is scrolled out of view or hidden, so its styles can hold still what moves in it: `ref={rest}`. */
export function rest(el: HTMLElement | null) {
  if (!el) return
  seen?.observe(el)
  return () => seen?.unobserve(el)
}
