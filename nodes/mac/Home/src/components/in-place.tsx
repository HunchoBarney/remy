import { useLayoutEffect } from "react"
import { MotionGlobalConfig } from "motion/react"

/** First inside an <Activity>: the page he comes back to is already in place. Without it Motion plays every row's entrance again, since showing a hidden page runs the same effects as adding it. */
export function InPlace() {
  useLayoutEffect(() => {
    MotionGlobalConfig.skipAnimations = true
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { MotionGlobalConfig.skipAnimations = false }) })
    return () => { cancelAnimationFrame(frame); MotionGlobalConfig.skipAnimations = false }
  }, [])
  return null
}
