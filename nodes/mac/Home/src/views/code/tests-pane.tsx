import { useLayoutEffect, useRef, useState } from "react"
import { Square } from "lucide-react"
import type { CodeClient, CodeTests } from "@/bridge/code"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { isActive, useActions, useFolder, useOffline, useThread } from "./parts"
import { ProjectSetup } from "./project-setup"
import "./harness.css"

export const testWords: Record<CodeTests["state"], string> = {
  running: "Testing", passed: "Tests passed", failed: "Tests failed", stopped: "Tests stopped", noCommand: "No test command",
}
/** A pass of only what changed isn't a pass of everything. */
export const partlyPassed = (tests?: CodeTests) => tests?.state === "passed" && tests.scopeUsed === "affected"
const took = (ms: number) => ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : `${Math.floor(ms / 60_000)} min ${Math.round(ms % 60_000 / 1000)} s`

export function Tests({ client, threadId }: { client: CodeClient; threadId: string }) {
  const thread = useThread(client, threadId)
  const folder = useFolder(client, thread?.folderId)
  const offline = useOffline(client)
  const actions = useActions(client)
  const [setup, setSetup] = useState(false)
  const output = useRef<HTMLPreElement>(null)
  const key = `${threadId}:tests`
  const tests = thread?.tests
  useLayoutEffect(() => {
    if (output.current && tests?.state === "running") output.current.scrollTop = output.current.scrollHeight
  }, [tests?.output, tests?.state])
  if (!thread) return null
  const running = tests?.state === "running"
  const blocked = offline || isActive(thread) || thread.workspaceMissing || actions.pending(key)
  const missing = folder?.setup ? !folder.setup.test : tests?.state === "noCommand"
  const run = (scope: "affected" | "all") => void actions.run(key, { type: "test", threadId, scope })
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {running ? <Button variant="destructive" disabled={offline || actions.pending(key)} onClick={() => void actions.run(key, { type: "stopTest", threadId })}><Square /> Stop</Button> :
          missing ? <Button disabled={offline} onClick={() => setSetup(true)}>Set up tests</Button> : <>
            <Button disabled={blocked} onClick={() => run("affected")}>Test what changed</Button>
            <Button variant="outline" disabled={blocked} onClick={() => run("all")}>Test everything</Button>
          </>}
      </div>
      {actions.error(key) && <p role="alert" className="mb-2 wrap-anywhere text-destructive">{actions.error(key)}</p>}
      {tests && (missing || tests.state !== "noCommand") ? <>
        <p role="status" className={tests.state === "failed" ? "text-destructive" : undefined}>
          {running ? <TextShimmer as="span">{testWords.running}</TextShimmer> : testWords[tests.state]}
          {tests.ms != null && !running && <span className="text-muted-foreground"> · {took(tests.ms)}</span>}
          {tests.scopeUsed && <span className="text-muted-foreground"> · {tests.scopeUsed === "all" ? "Everything" : "What changed"}</span>}
          {partlyPassed(tests) && tests.why && <span className="text-muted-foreground"> · {tests.why}</span>}
        </p>
        {tests.why && !partlyPassed(tests) && <p className="mt-1 text-small text-muted-foreground">{tests.why}</p>}
        {tests.command && <p className="mt-2 font-mono text-small wrap-anywhere text-muted-foreground">{tests.command}</p>}
        {tests.output && <pre ref={output} tabIndex={0} aria-label="Test output" className="code-output">{tests.output}</pre>}
      </> : !missing && <p className="text-muted-foreground">{isActive(thread) ? "Tests can run when this finishes" : "Not tested yet"}</p>}
      {folder && <ProjectSetup client={client} folderId={folder.id} open={setup} onOpenChange={setSetup} />}
    </div>
  )
}
