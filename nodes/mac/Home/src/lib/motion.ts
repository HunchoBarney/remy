/** The app's one set of timings. CSS has the same ones in index.css. */
export const easeOut = [0.23, 1, 0.32, 1] as const
/** Something small that changes in place. */
export const quick = { duration: 0.12, ease: easeOut } as const
/** Something that opens over the page. */
export const appear = { duration: 0.2, ease: easeOut } as const
/** Something that moves or makes room. */
export const spring = { type: "spring", duration: 0.3, bounce: 0 } as const
