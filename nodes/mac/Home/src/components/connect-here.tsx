import { useEffect } from "react"
import type { Turn } from "@/bridge/types"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { AppLogo } from "@/components/app-logo"
import { missingApp } from "@/lib/tool-words"
import { useClient, useRemyState } from "@/state"

/** Answers whose app was seen missing, by home, and whether he pressed Connect there. Kept outside the view, since signing in may take him away from it. */
const waiting = new Map<string, boolean>()

/** Under an answer that needed an app he hasn't connected: connects it, then goes on with what he `asked`, in his words, since the brain forgets a conversation after an hour. */
export function ConnectHere({ turn, asked }: { turn: Turn; asked?: string }) {
  const client = useClient()
  const { homeGeneration, apps, loaded, connection, connectingApps, errors, paused, stale } = useRemyState()
  const need = missingApp(turn)
  const here = homeGeneration + ":" + turn.id
  const app = apps.find(({ slug }) => slug === need?.slug)
  const known = loaded.apps && stale.apps === undefined
  const connected = app?.status === "connected"
  if (need && known && !connected && !waiting.has(here)) waiting.set(here, false)
  const goOn = () => {
    waiting.delete(here)
    client.ask(`I connected ${need!.name}. Go on with what I asked${asked ? `: “${asked}”` : "."}`)
  }
  const ready = Boolean(need) && known && connected && connection === "online" && !paused
  useEffect(() => { if (ready && waiting.get(here)) goOn() })
  if (!need || !known || !waiting.has(here)) return null
  if (connected) return <Button size="xs" variant="outline" disabled={!ready} onClick={goOn} className="mt-2 rounded-full">Go on with this</Button>
  const target = `connect-${need.slug}`
  const phase = connectingApps[need.slug]?.phase
  const signingIn = phase === "opening" || phase === "browser"
  return (
    <>
      <Button size="sm" variant="outline" disabled={connection !== "online" || paused || signingIn} className="mt-2 h-8 gap-2 rounded-full pr-3 pl-2 active:scale-[0.97]" onClick={() => { waiting.set(here, true); client.connectApp(need.slug) }}>
        {app?.logo && <AppLogo src={app.logo} name={need.name} className="size-4" />}{signingIn ? "Finish signing in to " + need.name + " in your browser" : (app ? "Reconnect " : "Connect ") + need.name}
      </Button>
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </>
  )
}
