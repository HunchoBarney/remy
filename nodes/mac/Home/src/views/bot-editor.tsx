import { useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useClient, useRemyState } from "@/state"
import type { Bot, BotAccess, BotDraft } from "@/bridge/types"
import { botAvatar } from "./bots-home"
import { BLANK, BotTemplatePicker, fromTemplate } from "./bot-template-picker"
import { BOT_TEMPLATES } from "../../../../../brain/src/bot-templates"

const grants = { tasks: "Open Remy tasks · titles and due dates", calendar: "Remy calendar · titles and times through tomorrow" }
const levels = { off: "Off", ask: "Ask each run", allow: "Allow" }
const access = Object.keys(grants) as (keyof typeof grants)[]
const sources = (bot: BotDraft, level: BotAccess) => access.filter(key => bot[key] === level).map(key => grants[key]).join("; ")
const MORNING = 8 * 60
export const clock = (minutes: number) => new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
const field = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
export const routine = (bot: BotDraft) => bot.trigger !== "daily" ? "On demand" : bot.time === undefined ? "Daily, when you open Bots" : `Daily at ${clock(bot.time)}`

function HostedNotice() {
  return <p className="text-small text-muted-foreground">Runs send instructions, requests and selected data to hosted AI and count toward your plan. Remy stores instructions and run history (requests and results) in the cloud.</p>
}

export function BotAccessSummary({ bot }: { bot: Bot }) {
  return <div className="space-y-1 text-small">
    <p>Allowed · {sources(bot, "allow") || "No sources"}</p>
    <p>Ask each run · {[bot.confirmRun && "Start", sources(bot, "ask")].filter(Boolean).join("; ") || "None"}</p>
    <HostedNotice />
  </div>
}

export function BotEditor({ existing, close }: { existing?: Bot; close: (id?: string) => void }) {
  const client = useClient()
  const { connection, paused, errors, writing, features, bots } = useRemyState()
  const schedules = features.includes("bots.schedule")
  const [template, setTemplate] = useState("blank")
  const [agreed, setAgreed] = useState(existing?.time)
  const [draft, setDraft] = useState<BotDraft>(() => {
    if (!existing) return BLANK
    const { name, instructions, tasks, calendar, avatar, trigger, confirmRun, time } = existing
    return { name, instructions, tasks, calendar, avatar, trigger, confirmRun, ...(time !== undefined ? { time } : {}) }
  })
  const timed = draft.trigger === "daily" && draft.time !== undefined
  const consented = !timed || draft.time === agreed
  const valid = draft.name.trim() && draft.instructions.trim() && consented
  const run = draft.trigger === "manual" ? "manual" : timed ? "timed" : "visit"
  const setRun = (value: string) => {
    const { time, ...rest } = draft
    setDraft(value === "manual" ? { ...rest, trigger: "manual" } : value === "visit" ? { ...rest, trigger: "daily" } : { ...rest, trigger: "daily", time: time ?? MORNING })
  }
  const pick = (id: string) => {
    const chosen = BOT_TEMPLATES.find((t) => t.id === id)
    setTemplate(chosen ? id : "blank")
    setAgreed(undefined)
    setDraft(chosen ? fromTemplate(chosen, bots?.bots ?? [], schedules) : BLANK)
  }
  const ask = !!draft.confirmRun || !!sources(draft, "ask")
  const disabled = writing["bots-change"] || paused || connection !== "online"
  const save = async () => {
    if (!valid || disabled) return
    const reply = await client.bots({ op: "save", bot: draft, ...(existing && { edit: existing.id, version: existing.version }), ...(timed && { consent: true as const }) })
    if (reply) close(existing?.id ?? reply.bots.at(-1)?.id)
  }
  return <Dialog open onOpenChange={(open) => { if (!open) close() }}>
    <DialogContent aria-describedby={undefined} className="max-h-[94dvh] gap-3 overflow-y-auto px-5 py-4 sm:max-w-[490px]">
      <DialogTitle>{existing ? "Edit bot" : "New bot"}</DialogTitle>
      <form onSubmit={(e) => { e.preventDefault(); void save() }} className="min-w-0 space-y-3 text-body">
        <fieldset disabled={disabled} className="min-w-0 space-y-3">
          {!existing && <BotTemplatePicker value={template} pick={pick} />}
          <label className="grid gap-1.5 font-medium">Name
            <Input autoFocus required maxLength={48} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          <ToggleGroup type="single" value={String(draft.avatar)} aria-label="Avatar" onValueChange={(n) => { if (n) setDraft({ ...draft, avatar: Number(n) }) }} className="w-full justify-between">
            {["Violet", "Orange", "Teal", "Blue", "Pink", "Gold"].map((color, n) => <ToggleGroupItem key={n} value={String(n)} aria-label={color} className="h-11 min-w-0 flex-1 rounded-xl px-1 data-[state=on]:ring-2 data-[state=on]:ring-blue"><img src={botAvatar(n)} alt="" className="size-9" /></ToggleGroupItem>)}
          </ToggleGroup>
          <label className="grid gap-1.5 font-medium">Instructions
            <Textarea required rows={3} maxLength={2000} className="max-h-52" value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
          </label>
          <label className="flex items-center justify-between gap-2 font-medium">Run
            <select value={run} className="min-w-0 rounded-md bg-muted px-2 py-1.5 font-normal" onChange={(e) => setRun(e.target.value)}>
              <option value="manual">On demand</option>
              <option value="visit">Daily, when I open Bots</option>
              {(schedules || existing?.time !== undefined) && <option value="timed">Daily at a set time</option>}
            </select>
          </label>
          {timed && <div className="space-y-2 rounded-xl bg-muted/60 p-3">
            <label className="flex items-center justify-between gap-2 font-medium">Time
              <input type="time" step={60} required value={field(draft.time!)} className="rounded-md bg-background px-2 py-1 font-normal tabular-nums"
                onChange={(e) => {
                  const [h, m] = e.target.value.split(":").map(Number)
                  if (Number.isInteger(h) && Number.isInteger(m)) setDraft({ ...draft, time: h * 60 + m })
                }} />
            </label>
            <label className="flex items-start gap-2.5 text-small">
              <Checkbox className="mt-0.5" checked={consented} onCheckedChange={(on) => setAgreed(on === true ? draft.time : undefined)} />
              <span>Runs daily at {clock(draft.time!)} while your Mac is on; uses your Remy budget.</span>
            </label>
            <p className="pl-6.5 text-small text-muted-foreground">If your Mac is off or asleep for more than an hour after that, it waits until you open Bots.</p>
          </div>}
          <div className="space-y-2">
            <h3 className="font-medium">Read access and approvals</h3>
            <label className="flex items-center justify-between gap-2 pr-3">Ask before running
              <Switch checked={!!draft.confirmRun} onCheckedChange={(confirmRun) => setDraft({ ...draft, confirmRun })} />
            </label>
            {access.map((key) => <label key={key} className="flex items-center justify-between gap-3 text-muted-foreground">{grants[key]}
              <select className="shrink-0 rounded-md bg-muted px-2 py-1.5 text-foreground" value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value as BotAccess })}>
                {Object.entries(levels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>)}
          </div>
        </fieldset>
        {draft.trigger === "daily" && <p className="text-small">{ask ? "Asks before running" : "Runs automatically"} {timed ? `at ${clock(draft.time!)} each day` : "the first time you open Bots each day"}, using these instructions.</p>}
        <HostedNotice />
        {errors["bots-change"] && <p role="alert" className="text-small text-destructive">{errors["bots-change"]}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => close()}>Cancel</Button>
          <Button type="submit" disabled={disabled || !valid}>{existing ? "Save changes" : "Create bot"}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
