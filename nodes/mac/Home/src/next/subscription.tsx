import { useContext, useEffect, useSyncExternalStore } from "react"
import { EngineControl, SignIn } from "@/views/code/engine-control"
import { CodeHere } from "./code/here"

export function ConnectPlan({ problem }: { problem: string }) {
  const client = useContext(CodeHere)
  const { codex, offline } = useSyncExternalStore(client.subscribe, client.getSnapshot)
  useEffect(() => {
    void client.wake?.()
    return () => client.sleep?.()
  }, [client])
  return <section className="mx-auto flex max-w-md flex-col items-start gap-3 py-6">
    <h2 className="text-lead font-semibold">Use your ChatGPT plan</h2>
    <p role="status" className="text-body text-muted-foreground">{problem}</p>
    {codex === "signedOut" && !offline ? <SignIn client={client} /> : <EngineControl client={client} />}
    <p className="text-small text-muted-foreground">Coding tasks run on your Mac. Prompts, files and tool output go to OpenAI. Team planning and server bots aren’t supported.</p>
  </section>
}
