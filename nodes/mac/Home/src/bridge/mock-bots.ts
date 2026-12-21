import type { Bot, BotRun, Bridge, Inbound, WaitingOn } from "./types"

export function withBotFixtures(bridge: Bridge, empty: boolean, schedules = true): Bridge {
  const bots: Bot[] = [
    { id: "planner", version: 1, paused: false, name: "Day planner", avatar: 1, instructions: "Plan my next 24 hours. Prioritize deadlines and flag conflicts.", trigger: "manual", tasks: "ask", calendar: "ask" },
    { id: "writer", version: 1, paused: false, name: "Brief writer", avatar: 2, instructions: "Summarize these notes in three lines.", trigger: "manual", tasks: "off", calendar: "off" },
  ]
  const now = Date.now()
  const history: BotRun[] = empty ? [] : [
    { bot: "writer", id: "post", state: "done", at: now - 3600000, request: "Design review notes", result: "Keep the calendar grid. Show overdue tasks first and move the review to Friday." },
    { bot: "planner", id: "day", state: "waiting", at: now - 7200000, request: "Plan tomorrow morning" },
  ]
  let waitingOn: WaitingOn[] = empty ? [] : [
    { id: "sign-in", item: "gmail:login", title: "Account login not working", detail: "Check for a reply from OpenAI Support.", at: now - 3 * 86400000 },
    { id: "quote", item: "outlook:estimate", title: "Kitchen quote", detail: "Check for a reply from Mike Alvarez.", at: now - 5 * 86400000 },
    { id: "keyboard", item: "gmail:repairs", title: "Replacement keyboard", detail: "Check whether the update from Northwind Repairs resolved this.", at: now - 16 * 86400000 },
  ]
  let tracking = !empty, revision = 1
  let receive: (message: Inbound) => void = () => {}
  let feed: Extract<Inbound, { type: "feed" }>["items"]
  const respond = (message: Inbound) => setTimeout(() => receive(message), 150)
  return {
    subscribe(listener) {
      receive = listener
      return bridge.subscribe((message) => {
        if (message.type === "features") return listener({ ...message, types: [...message.types, "bots.v1", ...(schedules ? ["bots.schedule"] : [])] })
        if (message.type === "feed") {
          feed = message.items
          return listener({ ...message, waitingOn: tracking ? waitingOn : [], botRevision: revision })
        }
        listener(message)
      })
    },
    send(message) {
      if (message.type !== "bots.get" && message.type !== "bots.change") return bridge.send(message)
      const id = message.id
      const command = message.type === "bots.change" ? message.command : undefined
      if (command) {
        revision++
        switch (command.op) {
          case "save": {
            if (bots.some((b) => b.id !== command.edit && b.name.toLowerCase() === command.bot.name.trim().toLowerCase()) || ["remy", "code", "follow-ups"].includes(command.bot.name.trim().toLowerCase())) {
              respond({ type: "error", id, error: "Choose a different bot name." })
              return
            }
            const prior = bots.find((b) => b.id === command.edit)
            if (prior) {
              Object.assign(prior, command.bot, { version: prior.version + 1 })
              if (command.bot.time === undefined) delete prior.time
            }
            else bots.push({ ...command.bot, id: crypto.randomUUID(), paused: false, version: 1 })
            break
          }
          case "tracking": tracking = command.enabled; break
          case "resolve": waitingOn = waitingOn.filter((t) => t.id !== command.thread); break
          case "track": {
            const item = feed?.find((i) => i.id === command.item)
            if (item) waitingOn.push({ id, item: item.id, title: item.title, detail: `Check for a reply from ${item.from?.name ?? "your contact"}.`, at: item.at })
            break
          }
          case "pause": {
            const bot = bots.find((b) => b.id === command.bot)!
            bot.paused = command.paused
            bot.version++
            for (const run of history) if (run.bot === bot.id && ["running", "waiting"].includes(run.state)) run.state = "stopped"
            break
          }
          case "run": {
            const bot = bots.find((b) => b.id === command.bot)!
            history.unshift({ id, bot: bot.id, at: Date.now(), request: command.request ?? bot.instructions, state: bot.confirmRun || bot.calendar === "ask" || bot.tasks === "ask" ? "waiting" : "running" })
            break
          }
          case "approve":
          case "stop": {
            const run = history.find((r) => r.id === command.run)!
            run.state = command.op === "approve" ? "running" : "stopped"
            run.at = Date.now()
          }
        }
      }
      for (const run of history) if (run.state === "running" && Date.now() - run.at >= 4000) {
        run.state = "done"
        run.result = "Sample result · " + run.request
        revision++
      }
      respond(structuredClone({ type: "bots", id, bots, tracking, revision, history, waitingOn: tracking ? waitingOn : [] }))
    },
  }
}
