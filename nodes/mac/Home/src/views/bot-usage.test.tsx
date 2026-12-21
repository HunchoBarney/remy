import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import { expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotsView } from "./bots"
import { requestedBot } from "./bots-home"

it("distinguishes a dropped answer from cancelled usage and keeps the specialist busy until settlement", () => {
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  for (const usage of ["pending", "unknown", "recorded"] as const) {
    requestedBot.set(client, "writer")
    client.state = { ...client.state, connection: "online", features: ["bots.v1"], bots: {
      tracking: false, revision: 1,
      bots: [{ id: "writer", name: "Writer", avatar: 1, instructions: "Summarize", trigger: "manual", tasks: "off", calendar: "off", paused: false, version: 1 }],
      history: [{ id: "run", bot: "writer", state: "stopped", request: "Brief", at: 1, usage }],
    } }
    const html = renderToStaticMarkup(<RemyProvider client={client}><BotsView /></RemyProvider>)
    expect(html).toContain(usage === "pending" ? "Usage pending" : usage === "unknown" ? "Usage unconfirmed" : "Usage recorded")
    const { document } = new Window()
    document.body.innerHTML = html
    const run = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Run now")
    expect(run?.disabled).toBe(usage === "pending")
  }
})

it("opens a requested specialist only in the Home that asked for it", () => {
  let emit: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (fn) => { emit = fn; return () => {} } })
  client.start()
  requestedBot.set(client, "writer")
  expect(requestedBot.take(client)).toBe("writer")
  expect(requestedBot.take(client)).toBeUndefined()
  requestedBot.set(client, "writer")
  emit({ type: "snapshot.clear" })
  expect(requestedBot.take(client)).toBeUndefined()
  client.dispose()
})
