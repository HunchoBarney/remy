import type { CodeClient } from "@/bridge/code"
import { createHarnessFixture, harnessScenarios, type HarnessScenario } from "@/views/code/harness-fixture"

/** The Mac's Code behind the preview's conversation about reconnecting, in one of the harness's states. */
export function codeHere(state: string): CodeClient | undefined {
  const scenario = harnessScenarios.find((s): s is HarnessScenario => s === "harness: " + state)
  if (!scenario) return
  const code = createHarnessFixture(scenario)
  let from = code.getSnapshot(), made: typeof from | undefined
  return {
    ...code,
    getSnapshot: () => {
      const now = code.getSnapshot()
      if (made && now === from) return made
      from = now
      return made = { ...now, threads: now.threads.map((t) => t.id === "cart" ? { ...t, core: "reconnect" } : t) }
    },
  }
}
