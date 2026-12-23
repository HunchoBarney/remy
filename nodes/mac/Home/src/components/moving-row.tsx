import type { ComponentProps } from "react"
import { motion, useIsPresent } from "motion/react"
import { quick, spring } from "@/lib/motion"

/** A row that comes or goes and takes its room with it, so what is below moves as one. On its way out it can't be reached any more. Space around it goes inside it. */
export function MovingRow({ as = "div", ...props }: ComponentProps<typeof motion.div> & { as?: "div" | "li" }) {
  const Tag = (as === "li" ? motion.li : motion.div) as typeof motion.div
  const present = useIsPresent()
  return (
    <Tag
      {...props}
      inert={!present}
      onClickCapture={present ? undefined : (e) => e.stopPropagation()}
      initial={{ opacity: 0, height: 0, overflow: "hidden" }}
      animate={{ opacity: 1, height: "auto", transitionEnd: { overflow: "visible" } }}
      exit={{ opacity: 0, height: 0, overflow: "hidden", transition: { ...spring, opacity: quick } }}
      transition={spring}
    />
  )
}
