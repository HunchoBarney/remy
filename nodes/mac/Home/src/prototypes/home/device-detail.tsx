import { AppLogo } from "@/components/app-logo"
import { DetailCard, Group } from "@/components/detail-card"
import { morphId, openDetail } from "@/lib/detail"
import { ago } from "@/lib/format"
import { useRemyState } from "@/state"
import { acts, kindOf, useDevices } from "./data"
import { DeviceShape, Screen } from "./shapes"
import { RunLine } from "./parts"
import { PlayPause, VolumeSlider } from "./kit"

/** A device opened from Home: its screen large, the agents on it, and what Remy last did there. */
export function DeviceDetail({ id, open, container }: { id: string; open: boolean; container: HTMLElement | null }) {
  const s = (useDevices() ?? []).find((x) => x.d.id === id)
  const { turns, deviceStates } = useRemyState()
  if (!s) return null
  const kind = kindOf(s.d)
  const recent = turns.flatMap((t) => (t.actions ?? []).filter((a) => acts(a, s.d)).map((a, i) => ({ ...a, at: t.at, key: t.id + i }))).reverse().slice(0, 5)
  return (
    <DetailCard open={open} onOpenChange={(o) => !o && openDetail(null)} container={container} layoutId={morphId({ kind: "device", id })} eyebrow={s.status} title={s.d.this ? "This Mac" : s.d.name}>
      <div className="space-y-4">
      <div className="grid place-items-center rounded-[12px] bg-muted/50 py-6">
        <DeviceShape kind={kind} width={kind === "ios" ? 104 : kind === "tv" ? 340 : 300} className={s.online ? undefined : "opacity-80"}>{s.online && deviceStates[id]?.playing?.art ? <img src={deviceStates[id]!.playing!.art} alt="" className="size-full object-cover" /> : <Screen s={s} />}</DeviceShape>
      </div>
      {s.online && deviceStates[id]?.playing && (
        <div className="flex items-center gap-3 rounded-[12px] border px-3 py-2">
          <div className="min-w-0 flex-1"><p className="truncate text-small font-medium">{deviceStates[id]!.playing!.title}</p><p className="text-meta text-muted-foreground">{deviceStates[id]!.playing!.app}</p></div>
          <PlayPause s={s} />
          <VolumeSlider s={s} className="w-[150px]" />
        </div>
      )}
      {s.runs.length > 0 && <Group title="Working on">{s.runs.map((r) => <RunLine key={r.id} run={r} />)}</Group>}
      {recent.length > 0 && (
        <Group title="Recently">
          {recent.map((a) => (
            <div key={a.key} className="flex items-center gap-2 py-1 text-small">
              <AppLogo name={a.app ?? "Remy"} className="size-4 rounded" />
              <span className="min-w-0 flex-1 truncate">{a.summary}</span>
              <span className="shrink-0 text-meta text-faint tabular">{ago(a.at)}</span>
            </div>
          ))}
        </Group>
      )}
      </div>
    </DetailCard>
  )
}
