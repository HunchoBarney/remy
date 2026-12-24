import { useState } from "react"
import { MotionConfig } from "motion/react"
import { useTheme } from "next-themes"
import { Switch } from "@/components/ui/switch"
import { Shell } from "@/shell"
import "./day-preview.css"

export default function DayPreview() {
  const { setTheme, resolvedTheme } = useTheme()
  const [reduce, setReduce] = useState(() => new URLSearchParams(location.search).has("reduce"))
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <div className="day-preview" data-reduce={reduce}>
        <div className="preview-controls">
          <label><Switch size="sm" checked={resolvedTheme === "dark"} onCheckedChange={(dark) => setTheme(dark ? "dark" : "light")} />Dark</label>
          <label><Switch size="sm" checked={reduce} onCheckedChange={setReduce} />Reduce motion</label>
        </div>
        <div className="day-window"><Shell native={false} /></div>
      </div>
    </MotionConfig>
  )
}
