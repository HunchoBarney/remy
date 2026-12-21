import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { Bot, BotDraft } from "@/bridge/types"
import { BOT_TEMPLATES, type BotTemplate } from "../../../../../brain/src/bot-templates"
import { botAvatar } from "./bots-home"

export const BLANK: BotDraft = { name: "", instructions: "", tasks: "off", calendar: "off", avatar: 3, trigger: "manual" }

/** A template's draft, ready to edit: a free name, and a daily time only where schedules are offered. */
export function fromTemplate(template: BotTemplate, bots: readonly Bot[], schedules: boolean): BotDraft {
  const { time, ...draft } = template.draft
  const taken = new Set(bots.map((b) => b.name.toLowerCase()))
  let name = draft.name
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${draft.name} ${n}`
  return { ...draft, name, ...(schedules && time !== undefined ? { time } : {}) }
}

export function BotTemplatePicker({ value, pick }: { value: string; pick: (id: string) => void }) {
  const chosen = BOT_TEMPLATES.find((t) => t.id === value)
  return <div className="space-y-1.5">
    <ToggleGroup type="single" value={value} aria-label="Start from" onValueChange={(id) => { if (id) pick(id) }} className="w-full flex-wrap justify-start gap-1.5">
      <ToggleGroupItem value="blank" className="h-8 rounded-full px-3 text-small">Blank</ToggleGroupItem>
      {BOT_TEMPLATES.map((t) => <ToggleGroupItem key={t.id} value={t.id} className="h-8 gap-1.5 rounded-full pl-1.5 pr-3 text-small">
        <img src={botAvatar(t.draft.avatar)} alt="" className="size-5" />{t.draft.name}
      </ToggleGroupItem>)}
    </ToggleGroup>
    <p className="min-h-[1lh] text-small text-muted-foreground" aria-live="polite">{chosen ? chosen.summary : "Start from scratch, or from a template you can change."}</p>
  </div>
}
