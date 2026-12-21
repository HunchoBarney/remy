import { useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useClient, useRemyState } from "@/state"
import type { Bot, BotAccess, BotDraft } from "@/bridge/types"
import { botAvatar } from "./bots-home"

const grants = { tasks: "Open Remy tasks · titles and due dates", calendar: "Remy calendar · titles and times through tomorrow" }
const levels = { off: "Off", ask: "Ask each run", allow: "Allow" }
const access = Object.keys(grants) as (keyof typeof grants)[]
const sources = (bot: BotDraft, level: BotAccess) => access.filter(key => bot[key] === level).map(key => grants[key]).join("; ")
export const routine = (bot: Bot) => bot.trigger === "daily" ? "First visit to Bots each day" : "On demand"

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
  const { connection, paused, errors, writing } = useRemyState()
  const [draft, setDraft] = useState<BotDraft>(() => {
    if (!existing) return { name: "", instructions: "", tasks: "off", calendar: "off", avatar: 3, trigger: "manual" }
    const { name, instructions, tasks, calendar, avatar, trigger, confirmRun } = existing
    return { name, instructions, tasks, calendar, avatar, trigger, confirmRun }
  })
  const valid = draft.name.trim() && draft.instructions.trim()
  const disabled = writing["bots-change"] || paused || connection !== "online"
  const save = async () => {
    if (!valid || disabled) return
    const reply = await client.bots({ op: "save", bot: draft, ...(existing && { edit: existing.id, version: existing.version }) })
    if (reply) close(existing?.id ?? reply.bots.at(-1)?.id)
  }
  return <Dialog open onOpenChange={(open) => { if (!open) close() }}>
    <DialogContent aria-describedby={undefined} className="max-h-[94dvh] gap-3 overflow-y-auto px-5 py-4 sm:max-w-[490px]">
      <DialogTitle>{existing ? "Edit bot" : "New bot"}</DialogTitle>
      <form onSubmit={(e) => { e.preventDefault(); void save() }} className="min-w-0 space-y-3 text-body">
        <fieldset disabled={disabled} className="min-w-0 space-y-3">
          <label className="grid gap-1.5 font-medium">Name
            <Input autoFocus required maxLength={48} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          <ToggleGroup type="single" value={String(draft.avatar)} aria-label="Avatar" onValueChange={(n) => { if (n) setDraft({ ...draft, avatar: Number(n) }) }} className="w-full justify-between">
            {["Violet", "Orange", "Teal", "Blue", "Pink", "Gold"].map((color, n) => <ToggleGroupItem key={n} value={String(n)} aria-label={color} className="h-11 min-w-0 flex-1 rounded-xl px-1 data-[state=on]:ring-2 data-[state=on]:ring-blue"><img src={botAvatar(n)} alt="" className="size-9" /></ToggleGroupItem>)}
          </ToggleGroup>
          <label className="grid gap-1.5 font-medium">Instructions
            <Textarea required rows={3} maxLength={2000} value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
          </label>
          <label className="flex items-center justify-between gap-2 font-medium">Run
            <select value={draft.trigger} className="min-w-0 rounded-md bg-muted px-2 py-1.5 font-normal" onChange={(e) => setDraft({ ...draft, trigger: e.target.value as BotDraft["trigger"] })}>
              <option value="manual">On demand</option>
              <option value="daily">First visit to Bots each day</option>
            </select>
          </label>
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
        {draft.trigger === "daily" && <p className="text-small">{draft.confirmRun || sources(draft, "ask") ? "Asks before running" : "Runs automatically"} on your first visit to Bots each day, using these instructions.</p>}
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
