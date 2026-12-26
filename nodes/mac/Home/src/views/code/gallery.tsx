import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { Moon, RotateCcw, Sun } from "lucide-react"
import { HomeDither } from "@/components/home-dither"
import { Button } from "@/components/ui/button"
import { Section } from "@/components/cards"
import "@/index.css"
import "../home.css"
import { CodeView } from "../code"
import { createCodeFixture, scenarios as today } from "./fixture"
import { createHarnessFixture, harnessScenarios, type HarnessScenario } from "./harness-fixture"
import { CodeHome, CodeWork } from "../code-home"
import { UseInCode } from "../code-chat"

const scenarios = [...today, ...harnessScenarios]
const createFixture = (scenario: typeof scenarios[number]) => (harnessScenarios as readonly string[]).includes(scenario)
  ? createHarnessFixture(scenario as HarnessScenario) : createCodeFixture(scenario as typeof today[number])

function Gallery() {
  const query = new URLSearchParams(location.search)
  const [scenario, setScenario] = useState(scenarios.find(item => item === query.get("state")) ?? "approval")
  const [dark, setDark] = useState(query.get("theme") === "dark")
  const [reduced, setReduced] = useState(query.get("motion") === "reduce" || matchMedia("(prefers-reduced-motion: reduce)").matches)
  const [reset, setReset] = useState(0)
  const [view, setView] = useState("Code")
  const [claudeFlag, setClaudeFlag] = useState(query.get("claude") !== "off")
  const client = useMemo(() => {
    const fixture = createFixture(scenario)
    return {
      ...fixture,
      key: `${scenario}:${reset}:${claudeFlag}`,
      openInClaude: claudeFlag,
      openDraft: (draft: string) => fixture.push({ open: { draft, nonce: Date.now() } }),
      openThread: (threadId: string) => fixture.push({ open: { threadId, nonce: Date.now() } }),
    }
  }, [scenario, reset, claudeFlag])
  const openCode = () => setView("Code")
  const message = "Make the cart total readable at narrow widths."
  document.documentElement.classList.toggle("dark", dark)
  document.documentElement.dataset.dither = "on"
  return (
    <MotionConfig key={String(reduced)} reducedMotion={reduced ? "always" : "user"}>
      <main className="relative isolate flex h-screen flex-col bg-background text-foreground">
        <HomeDither theme={dark ? "dark" : "light"} />
        <header className="flex h-[52px] shrink-0 items-center gap-2 px-5 text-small">
          <h1 className="mr-auto font-semibold">Synthetic</h1>
          <select aria-label="Surface" className="min-w-0 rounded-md bg-background/70 p-1" value={view}
            onChange={e => setView(e.target.value)}>
            {["Code", "Chat", "Home", "Bots"].map(name => <option key={name}>{name}</option>)}
          </select>
          <select aria-label="Scenario" className="min-w-0 rounded-md bg-background/70 p-1" value={scenario}
            onChange={e => setScenario(scenarios[e.target.selectedIndex])}>
            {scenarios.map(name => <option value={name} key={name}>{name}</option>)}
          </select>
          <Button variant="ghost" size="icon" title="Reset" aria-label="Reset" onClick={() => setReset(reset + 1)}><RotateCcw /></Button>
          <Button variant="ghost" size="icon" title="Dark mode" aria-label="Dark mode" aria-pressed={dark} onClick={() => setDark(!dark)}>
            {dark ? <Sun /> : <Moon />}
          </Button>
          <label className="flex items-center gap-1"><input type="checkbox" checked={claudeFlag}
            onChange={() => setClaudeFlag(!claudeFlag)} /> Open in Claude flag</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={reduced} onChange={() => setReduced(!reduced)} /> Reduce Motion</label>
        </header>
        <div className="min-h-0 flex-1">
          {view === "Code" ? <CodeView key={client.key} client={client} /> :
            <div className={`mx-auto h-full ${view === "Home" ? "max-w-2xl" : "max-w-md"} space-y-4 overflow-y-auto p-6`}>
              <h2 className="text-display font-semibold">{view} · Code</h2>
              {view === "Home" && <div data-home className="!block !h-auto"><div className="day-work !px-3 !pb-0"><div className="day-decisions">
                {(["decisions", "working", "ready"] as const).map(section =>
                  <Section key={section} className="day-optional" title={{ decisions: "Needs you", working: "Working on", ready: "Ready" }[section]}>
                    <div className="day-slot"><CodeHome section={section} client={client} openCode={openCode} /></div>
                  </Section>)}
              </div></div></div>}
              {view === "Bots" && <CodeWork client={client} openCode={openCode} />}
              {view === "Chat" && <><p>{message}</p><UseInCode text={message} client={client} openCode={openCode} /></>}
            </div>}
        </div>
      </main>
    </MotionConfig>
  )
}

if (import.meta.env.DEV) createRoot(document.getElementById("root")!).render(<Gallery />)
