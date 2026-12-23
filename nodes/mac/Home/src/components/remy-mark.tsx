import { createContext, useContext, useEffect, useId, useRef } from "react"
import { useReducedMotionConfig } from "motion/react"
import { useAwake } from "@/hooks/use-awake"

const eye = "M0,5.6 C0,1.6 2,0 4.3,0 C6.6,0 8.6,1.6 8.6,5.6 C8.6,9.6 6.6,11.2 4.3,11.2 C2,11.2 0,9.6 0,5.6Z"

/** The new app shows Remy's face once, where he talks to him. Inside this, only a mark with `talk` is drawn. */
export const FaceOnce = createContext(false)

export function RemyMark({ talk, ...mark }: MarkProps & { talk?: boolean }) {
  return useContext(FaceOnce) && !talk ? null : <Mark {...mark} />
}

type MarkProps = { size?: number; blink?: boolean; className?: string }
function Mark({ size = 28, blink = true, className }: MarkProps) {
  const id = useId().replace(/:/g, "")
  const reduce = useReducedMotionConfig()
  const eyes = useRef<(SVGPathElement | null)[]>([])
  const awake = useAwake()
  useEffect(() => {
    if (!blink || reduce || !awake) return
    const timer = setInterval(() => eyes.current.forEach((el) => el?.animate?.([
      { transform: "scaleY(1)", easing: "ease-in-out" },
      { transform: "scaleY(0.1)", easing: "ease-in-out" },
      { transform: "scaleY(1)" },
    ], { duration: 310 })), 5200)
    return () => clearInterval(timer)
  }, [blink, reduce, awake])
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" className={className} aria-hidden>
      <mask id={`m${id}`}>
        <rect width="100" height="100" fill="#fff" />
        <path d="M0,0L100,100M100,0L0,100" stroke="#000" strokeWidth="2.4" />
        <circle cx="50" cy="50" r="21" fill="#000" />
      </mask>
      <clipPath id={`c${id}`}>
        <path d="M30,14A10,10 0 0 1 40,4L60,4A10,10 0 0 1 70,14L70,21A9,9 0 0 0 79,30L86,30A10,10 0 0 1 96,40L96,60A10,10 0 0 1 86,70L79,70A9,9 0 0 0 70,79L70,86A10,10 0 0 1 60,96L40,96A10,10 0 0 1 30,86L30,79A9,9 0 0 0 21,70L14,70A10,10 0 0 1 4,60L4,40A10,10 0 0 1 14,30L21,30A9,9 0 0 0 30,21Z" />
      </clipPath>
      <g clipPath={`url(#c${id})`} mask={`url(#m${id})`}>
        <path d="M0,0H100L50,50Z" fill="#E85262" />
        <path d="M100,0V100L50,50Z" fill="#B8DC36" />
        <path d="M100,100H0L50,50Z" fill="#507EEC" />
        <path d="M0,100V0L50,50Z" fill="#F784AA" />
      </g>
      <circle cx="50" cy="50" r="19" className="fill-white dark:fill-black" />
      {[37.7, 53.7].map((x, i) => (
        <g key={x} transform={`translate(${x} 42.8)`}>
          <path
            ref={(el) => { eyes.current[i] = el }}
            d={eye}
            className="fill-ink dark:fill-paper"
            style={{ transformBox: "fill-box", transformOrigin: "center" }}
          />
        </g>
      ))}
    </svg>
  )
}
