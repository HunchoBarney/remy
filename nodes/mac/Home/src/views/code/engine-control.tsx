import { useState } from "react"
import type { CodeClient } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { Engine } from "./controls"
import { isActive, useActions, useCode } from "./parts"

function useSignIn(client: CodeClient) {
  const codex = useCode(client, s => s.codex)
  const actions = useActions(client)
  const [, redraw] = useState(0)
  const mark = (on?: boolean) => {
    if (client.kept) client.kept.signingIn = on
    redraw(n => n + 1)
  }
  return {
    signedOut: codex === "signedOut",
    waiting: codex === "signedOut" && client.kept?.signingIn === true,
    busy: actions.pending("connect"),
    connect: () => void actions.run("connect", { type: "connect" }).then(done => { if (done) mark(true) }),
    clear: () => mark(undefined),
  }
}

export function EngineControl({ client }: { client: CodeClient }) {
  const state = useCode(client, s => s)
  const actions = useActions(client)
  const signIn = useSignIn(client)
  return (
    <Engine state={state} busy={["refresh", "connect", "disconnect"].some(actions.pending)} signingIn={signIn.waiting}
      working={state.threads.some(isActive)} connect={signIn.connect}
      disconnect={() => void actions.run("disconnect", { type: "disconnect" })}
      refresh={() => {
        signIn.clear()
        void client.wake?.()
        void actions.run("refresh", { type: "refresh" })
      }} />
  )
}

/** Stands where Send would be until he is signed in. */
export function SignIn({ client }: { client: CodeClient }) {
  const { waiting, busy, connect } = useSignIn(client)
  const offline = useCode(client, s => Boolean(s.offline))
  return <span className="flex flex-wrap items-center justify-end gap-2">
    {waiting && <p role="status" className="text-small text-muted-foreground">Finish signing in in your browser, or connect again.</p>}
    <Button disabled={busy || offline} onClick={connect}>Connect ChatGPT</Button>
  </span>
}

export function Offline({ client }: { client: CodeClient }) {
  const offline = useCode(client, s => Boolean(s.offline))
  const cold = useCode(client, s => s.revision < 0)
  const actions = useActions(client)
  if (!offline) return null
  if (cold && client.connected?.() === false) return <p role="status">Code isn’t connected on this Mac.</p>
  return (
    <div className="flex items-center gap-2" role="status">Offline
      <Button size="sm" variant="ghost" disabled={actions.pending("refresh")} onClick={() => {
        void client.wake?.()
        void actions.run("refresh", { type: "refresh" })
      }}>{actions.pending("refresh") ? "Refreshing…" : "Refresh"}</Button>
    </div>
  )
}
