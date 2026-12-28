import { useContext, useEffect, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { SignIn } from "@/views/code/engine-control"
import { isActive, useActions } from "@/views/code/parts"
import { useWork } from "@/work/store"
import { CodeHere } from "./code/here"

export function ConnectPlan({ problem }: { problem?: string }) {
  const client = useContext(CodeHere)
  const { codex, codexAccount, disconnectRequired, planUnavailable, offline, threads } = useSyncExternalStore(client.subscribe, client.getSnapshot)
  const actions = useActions(client)
  const { offline: away, subscription } = useWork()
  const attached = client.connected?.() !== false
  const connected = disconnectRequired || codex === "ready" || codex === "limit" || codex === "signedOut" && Boolean(codexAccount)
  const unsupported = codex === "ready" && planUnavailable
  const busy = ["connect", "refresh", "disconnect"].some(actions.pending)
  const active = threads.some(isActive)
  const check = () => {
    void client.wake?.()
    void actions.run("refresh", { type: "refresh" })
  }
  const recovery = !attached || codex === "missing" ? "Open the latest Remy app on your Mac, then choose Create → Connect ChatGPT."
    : offline || codex === "unavailable" ? "Remy can’t reach Codex. Check your connection, then try again."
    : codex === "starting" ? "Waiting for Codex on this Mac…"
    : connected && active ? "Wait for your current work to finish before disconnecting."
    : unsupported ? "This Mac can’t use the current connection for Codex. Disconnect ChatGPT to switch accounts."
    : connected ? "To sign in again on this Mac, disconnect ChatGPT first." : undefined
  useEffect(() => {
    void client.wake?.()
    return () => client.sleep?.()
  }, [client])
  if (!problem) {
    if (!attached || away || !subscription?.macs.length || !disconnectRequired && !unsupported && codex !== "limit" && codex !== "signedOut") return null
    return <section className="mt-4 flex flex-wrap items-center gap-2 text-small">
      <p role="status" className="min-w-0 flex-1 basis-52 text-muted-foreground">{recovery ?? "Connect ChatGPT to run tasks on this Mac."}</p>
      {!offline && (connected
        ? <Button size="sm" variant="outline" disabled={active || busy} onClick={() => void actions.run("disconnect", { type: "disconnect" })}>Disconnect ChatGPT</Button>
        : <SignIn client={client} />)}
    </section>
  }
  return <section className="mx-auto flex max-w-md flex-col items-start gap-3 py-6">
    <h2 className="text-lead font-semibold">Use your ChatGPT plan</h2>
    <p role="status" className="text-body text-muted-foreground">{problem}</p>
    {!away && recovery && <p className="text-body">{recovery}</p>}
    {!away && attached && (codex === "signedOut" && !connected && !offline ? <SignIn client={client} />
      : connected && !offline ? <Button variant="outline" disabled={active || busy} onClick={() => void actions.run("disconnect", { type: "disconnect" })}>Disconnect ChatGPT</Button>
      : <Button variant="outline" disabled={busy} onClick={check}>{actions.pending("refresh") ? "Checking…" : "Check again"}</Button>)}
    <p className="text-small text-muted-foreground">Coding tasks run on your Mac. Prompts, files and tool output go to OpenAI. Automatic planning and server bots aren’t supported.</p>
  </section>
}
