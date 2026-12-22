import { Changes } from "@/views/code/changes-pane"
import { PullRequest } from "@/views/code/pull-request-pane"
import { TaskTerminal } from "@/views/code/terminal-pane"
import { Tests } from "@/views/code/tests-pane"
import "@/views/code/harness.css"
import type { Here } from "./here"

const parts = { changes: Changes, tests: Tests, terminal: TaskTerminal, pull: PullRequest }
export function HerePane({ here, pane }: { here: Here; pane: keyof typeof parts }) {
  const Part = parts[pane]
  return <div className="code-review h-full"><Part key={here.task} client={here.client} threadId={here.task} /></div>
}
