/**
 * Marks an element with how much room it has, for what's in it to style itself by: `ref={room(580, 800)}` with
 * `className="group/view"` gives `group-data-[room~=580]/view:flex` from 580 pixels up. The mark changes only as the
 * width passes one of these. A CSS container query says the same, but WebKit works out the styles of everything in the
 * box again for each new pixel, 10 to 30 ms a frame while a window is resized or a sidebar slides. Make it outside the
 * component, so it stays the same function. The built CSS sorts steps as words, so a four-digit one needs a `!` to win
 * over smaller ones. Fine for whole screens; a row or a card can keep a container query.
 */
export function room(...steps: number[]) {
  return (el: HTMLElement | null) => {
    if (!el) return
    const measure = () => {
      const { paddingLeft, paddingRight } = getComputedStyle(el)
      const width = el.clientWidth - (parseFloat(paddingLeft) || 0) - (parseFloat(paddingRight) || 0)
      const fits = steps.filter((step) => width >= step).join(" ")
      if (el.dataset.room !== fits) el.dataset.room = fits
    }
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(el)
    return () => resized.disconnect()
  }
}

/** The room a whole screen has, in either app. */
export const viewRoom = room(580, 610, 740, 760, 800)
/** The room what waits for him has on Home, where one of these is inside the other: the inner is never the narrower. */
export const workRoom = room(360, 366, 480, 640)
