import { useLayoutEffect, useRef, useState } from "react"
import { MotionConfig } from "motion/react"
import { ChevronRight, EyeOff, HeartPulse, MoonStar, X } from "lucide-react"
import { useTheme } from "next-themes"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { Shell } from "@/shell"
import { clock } from "@/lib/clock"
import "./day-preview.css"

const samples = { off: "Off", sample: "Sample", partial: "Partial", stale: "Stale", empty: "No reading", unlinked: "Not connected" }
type Sample = keyof typeof samples
const params = new URLSearchParams(location.search)
const requested = params.get("day") ?? "off"

function Recovery() {
  return (
    <span className="sample-recovery">
      <svg aria-hidden width="34" height="34" viewBox="0 0 34 34" fill="none" strokeWidth="3">
        <circle cx="17" cy="17" r="14.5" stroke="currentColor" opacity={.15} />
        <circle cx="17" cy="17" r="14.5" stroke="currentColor" pathLength="100" strokeDasharray="72 100" strokeLinecap="round" transform="rotate(-90 17 17)" />
        <HeartPulse x="9.5" y="9.5" size={15} strokeWidth={2} />
      </svg>
      <span><b>72%</b>Recovery</span>
    </span>
  )
}

function Reading({ sample }: { sample: Sample }) {
  const [visible, setVisible] = useState(true)
  const toggle = useRef<HTMLButtonElement>(null)
  const focus = useRef(false)
  useLayoutEffect(() => {
    if (focus.current) toggle.current?.focus({ preventScroll: true })
    focus.current = false
  }, [visible])
  const show = (value: boolean) => { focus.current = true; setVisible(value) }
  if (sample === "off") return null
  if (sample !== "sample" && sample !== "partial") return <span className="sample-empty">WHOOP · {samples[sample]}</span>
  if (!visible) return <button ref={toggle} className="sample-empty" onClick={() => show(true)}>Show WHOOP sample</button>
  const complete = sample === "sample"
  const date = new Date(clock()).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button ref={toggle} className="sample-reading" aria-label={`WHOOP sample, ${date}. ${complete ? "7h 24m asleep, 1h below sample goal, HRV 64 ms." : "Partial sleep data."} 72% Recovery, resting heart rate 52 bpm.`}>
          <span className="sample-sleep">
            <span><MoonStar size={18} /><b>{complete ? "7h 24m" : "Partial"}</b> {complete ? "asleep" : "sleep data"}</span>
            {complete ? "1h below sample goal" : "Deep not reported"}
          </span>
          <Recovery />
          <span className="sample-vitals">
            <span>HRV <strong>{complete ? "64 ms" : "Unavailable"}</strong></span>
            <span>Resting <strong>52 bpm</strong></span>
          </span>
          <span className="sample-source">WHOOP<ChevronRight size={14} /></span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} collisionPadding={10} className="sample-details motion-reduce:animate-none" aria-label="WHOOP sample details" onCloseAutoFocus={(e) => { if (!visible || !toggle.current?.hasAttribute("aria-haspopup")) e.preventDefault() }}>
        <header>
          <div><b>WHOOP · Sample</b><p>{date} · Sleep ended 7:10 AM</p></div>
          <button aria-label="Close WHOOP details" onClick={() => toggle.current?.click()}><X size={16} /></button>
        </header>
        <div className="sample-lead">
          <div>
            <h2>{complete ? <><b>7h 24m</b> asleep</> : "Partial sleep data"}</h2>
            <p>{complete ? "1h below the 8h 24m sample goal" : "Deep not reported"}</p>
          </div>
          <Recovery />
        </div>
        {complete && <div className="sample-bar" aria-hidden><i /><i /><i /></div>}
        <dl className="sample-labels">
          <div><dt>Light</dt><dd>4h</dd></div>
          <div><dt>Deep</dt><dd>{complete ? "1h 24m" : "Unavailable"}</dd></div>
          <div><dt>REM</dt><dd>2h</dd></div>
        </dl>
        <dl className="sample-metrics">
          <div><dt>Sleep performance</dt><dd>{complete ? "88%" : "Unavailable"}</dd></div>
          <div><dt>Heart rate variability (HRV)</dt><dd>{complete ? "64 ms" : "Unavailable"}</dd></div>
          <div><dt>Resting heart rate</dt><dd>52 bpm</dd></div>
        </dl>
        <button onClick={() => show(false)}><EyeOff size={14} /> Hide from Home</button>
      </PopoverContent>
    </Popover>
  )
}

export default function DayPreview() {
  const { setTheme, resolvedTheme } = useTheme()
  const [reduce, setReduce] = useState(params.has("reduce"))
  const [sample, setSample] = useState<Sample>(Object.hasOwn(samples, requested) ? requested as Sample : "off")
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <div className="day-preview" data-reduce={reduce}>
        <div className="preview-controls">
          <label>WHOOP sample
            <select aria-label="WHOOP sample" value={sample} onChange={(e) => setSample(e.target.value as Sample)}>
              {Object.entries(samples).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          </label>
          <label><Switch size="sm" checked={resolvedTheme === "dark"} onCheckedChange={(dark) => setTheme(dark ? "dark" : "light")} />Dark</label>
          <label><Switch size="sm" checked={reduce} onCheckedChange={setReduce} />Reduce motion</label>
        </div>
        <div className="sample-window"><Shell native={false} dayPreview={<Reading key={sample} sample={sample} />} /></div>
      </div>
    </MotionConfig>
  )
}
