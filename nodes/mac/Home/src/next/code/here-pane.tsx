import { Changes } from "@/views/code/changes-pane"
import { PullRequest } from "@/views/code/pull-request-pane"
import { TaskTerminal } from "@/views/code/terminal-pane"
import { Tests } from "@/views/code/tests-pane"
import "@/views/code/harness.css"
import type { ReactNode } from "react"
import type { Here } from "./here"

const parts = { changes: Changes, tests: Tests, pull: PullRequest }
export function HerePane({ here: { client, task }, pane, commands }: { here: Here; pane: keyof typeof parts | "terminal"; /** What the agent ran, which is first in Terminal. */ commands: ReactNode }) {
  const Part = pane === "terminal" ? undefined : parts[pane]
  return <div className="code-review h-full">{Part ? <Part key={task} client={client} threadId={task} /> : <TaskTerminal key={task} client={client} threadId={task} commands={commands} />}</div>
}
