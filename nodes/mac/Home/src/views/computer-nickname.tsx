import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useClient, useRemyState } from "@/state"

export function ComputerNickname({ computer, runner, ready }: {
  computer: { id: string; name: string; nickname?: string }
  runner: boolean
  ready: boolean
}) {
  const { connection, features, writing, errors, devices, stale } = useRemyState()
  const client = useClient()
  const [draft, setDraft] = useState<{ text: string; was: string | null }>()
  if (!features.includes("device.nickname")) return null
  const target = runner ? "runner" : "device"
  const key = "nickname-" + computer.id
  const saving = writing[key]
  const disabled = !ready || connection !== "online" || !devices || stale.devices !== undefined || !!errors["load-devices"] || saving
  const nickname = computer.nickname ?? null
  const open = (show: boolean) => {
    if (saving) return
    client.clearError(key)
    setDraft(show ? { text: nickname ?? "", was: nickname } : undefined)
  }
  const save = async (value: string | null) => {
    if (disabled || !draft || draft.was !== nickname || value === nickname) return
    const result = await client.write({ type: "device.nickname", target, device: computer.id, nickname: value, was: draft.was }, key, "ok")
    if (!result) return
    const state = client.state
    if (!runner && state.connection === "online" && (state.devices?.find((d) => d.id === computer.id)?.nickname ?? null) !== value) client.loadDevices()
    setDraft(undefined)
  }
  const text = draft?.text.trim()
  const changed = !!draft && !saving && nickname !== draft.was
  return (
    <Dialog open={!!draft} onOpenChange={open}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs" disabled={disabled} className="mt-1 -ml-2 rounded-full px-2 text-muted-foreground">{nickname ? "Edit nickname" : "Add nickname"}</Button>
      </DialogTrigger>
      {draft && <DialogContent showCloseButton={false} aria-describedby={undefined}>
        <DialogTitle>Computer nickname</DialogTitle>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (text) void save(text) }}>
          <Input aria-label="Nickname" autoFocus maxLength={48} value={draft.text} placeholder={computer.name} readOnly={saving} onChange={(e) => setDraft({ ...draft, text: e.target.value })} onFocus={(e) => e.target.select()} />
          {changed ? <p role="status" className="text-small wrap-anywhere">Changed on another device to {nickname ?? computer.name}. Reopen to edit.</p>
            : errors[key] && <p role="alert" className="text-small text-coral wrap-anywhere">{errors[key]}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {nickname && <Button type="button" variant="ghost" className="mr-auto rounded-full" disabled={disabled || changed} onClick={() => void save(null)}>Reset nickname</Button>}
            <Button type="button" variant="ghost" className="rounded-full" disabled={saving} onClick={() => open(false)}>Cancel</Button>
            <Button type="submit" variant="primary" className="rounded-full" disabled={disabled || changed || !text || text === nickname}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      </DialogContent>}
    </Dialog>
  )
}
