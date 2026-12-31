// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { clock } from "@/lib/format"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { draftBot } from "./bot-draft"
import { Bots } from "./bots"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

async function open(id: string, features: string[] = [], change: (work: Work) => void = () => {}) {
  const source = new MockWork("live"), route = new Route()
  change(source.read())
  route.go({ area: "bots", id })
  const send = vi.fn()
  let receive: (message: never) => void = () => {}
  const client = new RemyClient({ send, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  receive({ type: "features", types: features } as never)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Bots route={route} container={null} /></WorkProvider></RemyProvider></TooltipProvider>))
  const click = (at: Element | null | undefined) => act(async () => { at!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  const limits = () => el.querySelector('section[aria-label="Limits"]')
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)
  const press = async (name: string) => { await click(button(name)); await settle() }
  const type = (field: Element, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const leave = async (field: Element) => { await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) }); await settle() }
  const enter = async (field: Element) => { await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) }); await settle() }
  const part = (label: string) => el.querySelector(`section[aria-label="${label}"]`)
  return {
    client,
    push: (message: object) => act(async () => receive(message as never)),
    el, route, source, send, limits, button, press, type, leave, enter, part,
    bot: () => source.read().agents.find((a) => a.id === id),
    pick: async (now: string, next: string) => {
      await click([...limits()!.querySelectorAll("button")].find((b) => b.textContent === now))
      const choices = [...document.querySelectorAll("[cmdk-item]")]
      await click(choices.find((c) => c.textContent === next))
      await act(async () => { await new Promise((done) => setTimeout(done, source.delay + 50)) })
      return choices.map((c) => c.textContent)
    },
  }
}

it("lets him see and lift what holds a bot back", async () => {
  const { source, limits, pick } = await open("atlas")
  const atlas = () => source.read().agents.find((a) => a.id === "atlas")!
  expect(limits()?.textContent).toBe("LimitsAsk before it runsScheduled runsChangesAllowedTo-dos and eventsTitles and times")
  await pick("Titles and times", "Everything")
  expect(atlas().sees).toBe("all")
  await pick("Scheduled runs", "Every run")
  expect(atlas().asks).toBe("always")
})

it("offers a bot only the limits that fit it, and Remy none", async () => {
  const scout = await open("scout")
  expect(scout.limits()?.textContent).toBe("LimitsAsk before it runsNeverChangesAllowed")
  expect(await scout.pick("Never", "Every run")).toEqual(["Every run", "Never"])
  act(() => root?.unmount())
  expect((await open("remy")).limits()).toBeNull()
})

it("runs a bot now, once, and shows the run on its page", async () => {
  const { source, press, button, el } = await open("scout")
  await press("Run now")
  await press("Run now")
  expect(source.read().threads.filter((t) => t.id === "thr_scout")).toHaveLength(1)
  expect(el.textContent).toContain("Run now")
  expect(source.read().threads.find((t) => t.id === "thr_scout")?.state).toBe("running")
  await press("Pause")
  expect((button("Run now") as HTMLButtonElement).disabled).toBe(true)
})

it("doesn't run a bot without what he is writing to it", async () => {
  const { el, type, button } = await open("scout")
  const ask = el.querySelector('textarea[aria-label="Ask Scout"]')!
  await type(ask, "Only the 27-inch ones")
  expect(button("Run now")).toMatchObject({ disabled: true, title: "Send or clear what you’re writing first" })
  await type(ask, "")
  expect(button("Run now")!.disabled).toBe(false)
})

it("takes a new time and updates the next scheduled time", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 14, 7, 0) })
  const { bot, part, type, leave, el } = await open("juno", ["bots.schedule"])
  expect(part("Runs")?.textContent).toContain("Next on the schedule: today at 8:00")
  const time = el.querySelector('input[aria-label="Time"]')!
  await type(time, "06:15")
  await leave(time)
  expect(bot()?.schedule?.minute).toBe(6 * 60 + 15)
  expect(part("Runs")?.textContent).toContain("Next on the schedule: tomorrow at 6:15")
  vi.useRealTimers()
})

it("keeps a schedule's time zone when its time changes, and holds the field while that is saved", async () => {
  const { source, bot, part, type, leave, el } = await open("juno", ["bots.schedule"])
  await act(async () => { await source.run({ type: "agent.update", agent: "juno", patch: { schedule: { minute: 480, time_zone: "Europe/Paris" } } }) })
  const time = el.querySelector<HTMLInputElement>('input[aria-label="Time"]')!
  await type(time, "09:30")
  await act(async () => { time.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })
  expect(time.readOnly).toBe(true)
  await leave(time)
  expect(bot()?.schedule).toEqual({ minute: 570, time_zone: "Europe/Paris" })
  expect(time.readOnly).toBe(false)
  expect(part("Runs")).not.toBeNull()
})

it("promises no time while bot schedules are off", async () => {
  const { part } = await open("juno")
  expect(part("Runs")?.textContent).toContain("Bot schedules are off, so it only runs when you ask.")
  expect(part("Runs")?.textContent).not.toContain("Next on the schedule:")
})

it("keeps the previous scheduled outcome when paused or reopened without borrowing another bot’s history", async () => {
  const at = Date.UTC(2026, 0, 6, 20)
  const { part, route, press } = await open("juno", ["bots.schedule"], (work) => {
    work.lastScheduledRuns = { juno: { at, state: "failed" } }
  })
  const last = () => part("Runs")!.querySelector("time")?.dateTime
  expect(last()).toBe(new Date(at).toISOString())
  expect(part("Runs")!.textContent).toContain("Failed")
  await press("Pause")
  expect(part("Runs")!.textContent).toContain("Paused")
  expect(part("Runs")!.textContent).not.toContain("Next on the schedule:")
  await act(async () => route.go({ area: "bots", id: "atlas" }))
  expect(last()).toBeUndefined()
  expect(part("Runs")!.textContent).toContain("No past run to show.")
  expect(part("Runs")!.textContent).toContain("Next on the schedule:")
  expect(part("Limits")!.textContent).toContain("Ask before it runsScheduled runs")
  await act(async () => route.go({ area: "bots", id: "juno" }))
  expect(last()).toBe(new Date(at).toISOString())
  expect(part("Runs")!.textContent).toContain("Paused")
})

it("doesn’t give a next time when the bot loses access to its Mac", async () => {
  const { part, source, button, el, route } = await open("pixel", ["bots.schedule"], (work) => {
    const bot = work.agents.find((a) => a.id === "pixel")!
    bot.runner_id = "mac"
    bot.paused = false
    work.coders = [{ id: "mac", name: "Mac", kind: "mac", online: true }]
    work.projects.find((p) => p.id === bot.project)!.folders = [{ runner: "mac", name: "Project", folder: "project" }]
    work.subscription = { macs: ["mac"], offers: { mac: [{ folder: "project" }] } }
  })
  expect(part("Runs")!.textContent).toContain("Next on the schedule:")
  expect(part("Runs")!.textContent).toContain("Skipped times don’t appear as runs here.")
  const eligible = el.querySelector('[title="This shows Codex access, not plan coverage or charges."]')
  expect(eligible?.textContent).toContain("Codex available on its Mac")
  expect(el.textContent).not.toContain("Runs on your ChatGPT plan")
  const plan = "You need a ChatGPT plan with Codex access and token sharing enabled."
  await act(async () => {
    source.read().subscription = { macs: [], problem: plan }
    await source.run({ type: "agent.update", agent: "pixel", patch: { paused: false } })
  })
  expect(el.textContent).toContain(plan)
  expect(el.textContent).not.toContain("Codex available on its Mac")
  expect(button("Run now")).toMatchObject({ disabled: true })
  expect(part("Runs")!.textContent).not.toContain("Next on the schedule:")
  expect(part("Runs")!.textContent).toContain("Can’t run automatically right now.")
  await act(async () => route.go({ area: "bots", id: "juno" }))
  expect(part("Runs")!.textContent).not.toContain("Next on the schedule:")
})

it.each(["scheduled", "always", "never"] as const)("shows the next scheduled time in the room and Everyone after a missed slot (approval: %s)", async (approval) => {
  const next = Date.UTC(2026, 9, 15, 6)
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 14, 6, 1) })
  try {
    const { part, limits, el, route } = await open("juno", ["bots.schedule"], (work) => {
      const bot = work.agents.find((a) => a.id === "juno")!
      bot.asks = approval === "never" ? undefined : approval
      bot.schedule = { minute: 480, time_zone: "Europe/Paris" }
      work.threads.push({ id: "overlap", agent: bot.id, title: "Earlier run still going", state: "running", at: Date.UTC(2026, 9, 14, 5, 59) })
    })
    expect(el.textContent).toContain("Earlier run still going")
    expect(part("Runs")!.textContent).toContain("Next on the schedule: tomorrow at " + clock(next))
    expect(part("Runs")!.textContent).not.toContain("Asks to run")
    expect(part("Runs")!.textContent).toContain("No past run to show.")
    expect(el.querySelector('input[aria-label="Time"]')).toHaveProperty("value", "08:00")
    expect(limits()!.textContent).toContain("Ask before it runs" + (approval === "scheduled" ? "Scheduled runs" : approval === "always" ? "Every run" : "Never"))

    await act(async () => route.go({ area: "bots" }))
    const scheduled = part("On the schedule")!
    const row = [...scheduled.querySelectorAll("button")].find((b) => b.textContent?.includes("Juno"))
    expect(row?.textContent).not.toContain("Every day at 8 AM")
    if (approval === "never") expect(row?.textContent).not.toContain("Asks before running")
    else expect(row?.textContent).toContain("Asks before running")
    const slot = row?.querySelector("time")
    expect(slot?.dateTime).toBe(new Date(next).toISOString())
    expect(slot?.textContent).toBe("Tomorrow" + clock(next))
  } finally {
    vi.useRealTimers()
  }
})


it("renames a bot, and leaves Remy its name", async () => {
  const scout = await open("scout")
  await scout.press("Edit name")
  const name = scout.el.querySelector('input[aria-label="Name"]')!
  await scout.type(name, "Hawk")
  await scout.enter(name)
  expect(scout.bot()?.name).toBe("Hawk")
  act(() => root?.unmount())
  const remy = await open("remy")
  expect(remy.button("Edit name")).toBeUndefined()
  expect(remy.button("Run now")).toBeUndefined()
  expect(remy.button("Delete bot")).toBeUndefined()
})

it("asks once before deleting a bot, then keeps only its name on its chats", async () => {
  const { source, route, press, bot } = await open("atlas")
  await press("Delete bot")
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Its past chats stay, with its name.")
  expect(bot()).toBeDefined()
  await press("Delete")
  expect(bot()).toBeUndefined()
  expect(route.read()).toEqual({ area: "bots" })
  act(() => route.go({ area: "bots", page: "chat", id: "day" }))
  expect(document.body.textContent).toContain("Atlas was deleted. This chat takes no more messages.")
  expect(document.querySelector('textarea[aria-label="Reply"]')).toBeNull()
  expect(source.read().threads.find((t) => t.id === "day")?.agent).toBe("atlas")
})

it("keeps a conversation started on a bot's page in Bots, with the page behind it", async () => {
  const { route, type, enter, el } = await open("scout")
  const ask = el.querySelector('textarea[aria-label="Ask Scout"]')!
  await type(ask, "What is cheap today?")
  await enter(ask)
  expect(route.read()).toMatchObject({ area: "bots", page: "chat" })
  expect(document.body.textContent).toContain("What is cheap today?")
  await act(async () => route.step(-1))
  expect(route.read()).toEqual({ area: "bots", id: "scout" })
  expect(el.textContent).toContain("What is cheap today?")
})

it("says how its past work ended", async () => {
  const { part, source } = await open("pixel")
  const text = part("Work")!.textContent!
  const failed = source.read().threads.find((t) => t.agent === "pixel" && t.state === "failed")!
  expect(text).toContain(failed.title + failed.step)
  expect(text).not.toContain("Nothing yet")
})

it("says once that a task it lists has run, and keeps its earlier runs", async () => {
  const { part } = await open("pixel", [], (work) => {
    const task = work.threads.find((t) => t.agent === "pixel" && t.state === "failed")!
    task.title = "Tidy the icons"
    const ran = (id: string, at: number, text: string) => ({ id, at, agent: "pixel", text, thread: task.id, task: task.title, item: { kind: "agent" as const, id: "pixel" } })
    work.did = [ran("last", 3, "Pixel didn't finish its run"), ran("before", 2, "Pixel finished its run"), { ...ran("sent", 1, "Sent the icons"), item: undefined }]
  })
  const text = part("Work")!.textContent!
  expect(text).toContain("Tidy the icons")
  expect(text).not.toContain("Pixel didn't finish its run")
  expect(text).toContain("Pixel finished its runTidy the icons")
  expect(text).toContain("Sent the iconsTidy the icons")
})

it("says what another running task is doing now, not what it made before", async () => {
  const { source, part } = await open("patch", [], (work) => work.threads.push({ ...work.threads.find((t) => t.id === "reconnect")!, id: "second", title: "Second task", parent: undefined, at: 1, step: "Running the tests now", result: "Yesterday’s pull request" }))
  expect(source.read().threads.some((t) => t.id === "second")).toBe(true)
  expect(part("Work")!.textContent).toContain("Second taskRunning the tests now")
  expect(part("Work")!.textContent).not.toContain("Yesterday’s pull request")
})

const wanted = async (change?: (work: Work) => void, reading = false, features: string[] = []) => {
  const page = await open("remy", features, change)
  /** Answers the last time his apps were asked for. */
  const listed = () => page.push({ type: "apps", id: page.send.mock.calls.map(([m]) => m as { type: string; id: string }).filter((m) => m.type === "apps.list").at(-1)!.id, apps: [] })
  await page.push({ type: "connection", state: "online" })
  if (!reading) await listed()
  await act(async () => page.route.go({ area: "bots", page: "new" }))
  const dialog = () => document.querySelector("[role=dialog]")!
  return { ...page, listed, dialog, says: () => dialog().querySelector("[role=status]")?.textContent, ask: (text: string) => page.type(dialog().querySelector("textarea")!, text) }
}

it("offers a time for a bot only while schedules are on", async () => {
  const off = await wanted()
  expect(off.dialog().textContent).not.toMatch(/every (night|morning)/)
  await off.ask("Watch flight prices every morning, called Scoutly")
  expect(off.dialog().textContent).toContain("Bot schedules are off")
  expect(off.button("Every day at 8:00")).toBeUndefined()
  const run = vi.spyOn(off.source, "run")
  await off.press("Create Scoutly")
  expect((run.mock.calls[0][0] as { agent: { schedule?: object } }).agent.schedule).toBeUndefined()
  await act(async () => off.route.go({ area: "bots", id: "juno" }))
  expect(off.part("Runs")!.querySelector("button, input")).toBeNull()
  act(() => root?.unmount())
  document.body.innerHTML = ""

  const on = await wanted(undefined, false, ["bots.schedule"])
  expect(on.dialog().textContent).toMatch(/every night.*every morning/)
  await on.ask("Watch flight prices every morning, called Scoutly")
  expect(on.dialog().textContent).not.toContain("Bot schedules are off")
  const made = vi.spyOn(on.source, "run")
  expect(on.button("Create Scoutly")?.disabled).toBe(true)
  await on.enter(on.dialog().querySelector("textarea")!)
  expect(made).not.toHaveBeenCalled()
  await on.press("Review: Every day at 8 AM")
  const time = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((option) => option.textContent === "Every day at 8 AM")!
  await act(async () => { time.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  await on.press("Create Scoutly")
  expect((made.mock.calls[0][0] as { agent: { schedule?: object } }).agent.schedule).toMatchObject({ minute: 480 })
  await act(async () => on.route.go({ area: "bots", id: "juno" }))
  expect(on.part("Runs")!.querySelector('input[aria-label="Time"]')).not.toBeNull()
})

it.each(["Read my mail every morning and tell me what matters", "Read my email every morning and tell me what matters", "Keep my mailbox tidy"])("gives a bot his mail accounts for “%s”", async (text) => {
  const { dialog, says, ask } = await wanted()
  await ask(text)
  expect(dialog().textContent).toContain("Handles mail")
  expect(dialog().textContent).toContain("karan@example.com· Read and act")
  expect(says()).toBeUndefined()
})

it.each([
  ["Fix bugs in the mail app", "code"], ["Fix failing tests in our mail service every night", "code"], ["Research new laptops and mail me a summary", "research"], ["Track my parcel and email me when it moves", "research"],
  ["Watch my inbox every day", "mail"], ["Build a digest of my email every morning", "mail"], ["Handle my mail, then email me a summary", "mail"],
  ["Fix the bugs in our mail integration", "code"], ["Fix the bug in the mail-server", "code"],
  ["Email clients who haven’t paid every Monday", "mail"], ["Email service updates to my customers", "mail"], ["Send an email template to new customers", "mail"], ["Email me every day with what is unread", "mail"],
])("makes “%s” a %s bot", (text, kind) => expect(draftBot(text, new MockWork("live").read()).kind).toBe(kind))

it("says a mail bot can't read his mail once its mail accounts are taken away", async () => {
  const { button, dialog, press, says, ask } = await wanted()
  await ask("Read my mail every morning, called Posty")
  await press("Remove karan@example.com")
  expect(says()).toBeUndefined()
  await press("Remove hello@remy.example")
  expect(says()).toBe("Posty can’t read your mail until it has a mail account.")
  expect(button("Connect Gmail")).toBeUndefined()
  await ask("Fix failing tests every night")
  expect(dialog().textContent).toContain("Codes remy")
  expect(says()).toBeUndefined()
})

it("leaves out the accounts he took away in a draft kept from before, and doesn't send how it was changed", async () => {
  const { client, source, button, dialog, press } = await wanted()
  await act(async () => client.words.set("new bot", { text: "Read my mail every morning, called Posty", edits: { connections: { "gmail-1": "read" } } }))
  expect(button("Remove hello@remy.example")).toBeUndefined()
  expect(dialog().textContent).toContain("karan@example.com· Read only")
  await press("· Read only")
  const run = vi.spyOn(source, "run")
  await press("Create Posty")
  const { agent } = run.mock.calls[0][0] as unknown as { agent: object }
  expect(agent).toMatchObject({ name: "Posty", connections: { "gmail-1": "act" } })
  expect(agent).not.toHaveProperty("access")
})

/** Picks a kind on New bot's card, and reads the accounts it then has. */
const kinds = async (page: Awaited<ReturnType<typeof wanted>>) => {
  const has = () => [...page.dialog().querySelectorAll("[aria-label^=Remove]")].map((b) => b.parentElement!.textContent!.trim())
  const choose = async (now: string, next: string) => {
    await page.press(now)
    const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((c) => c.textContent!.startsWith(next))!
    await act(async () => item.click())
    return has()
  }
  return { has, choose }
}

it("lets him say what a new bot does, and swaps only the accounts it guessed", async () => {
  const page = await wanted()
  const { has, choose } = await kinds(page)
  const mail = ["karan@example.com· Read and act", "hello@remy.example· Read and act"]
  await page.ask("Keep an eye on the letters, called Posty")
  expect(has()).toEqual([])
  expect(await choose("Helps out", "Handles mail")).toEqual(mail)
  expect(page.says()).toBeUndefined()
  expect(await choose("Account", "Slack")).toEqual([...mail, "Remy· Read only"])
  expect(await choose("Handles mail", "Finds things out")).toEqual(["Remy· Read only"])
  expect(await choose("Finds things out", "Codes")).toEqual(["HunchoBarney· Read and act", "Remy· Read only"])
  expect(page.dialog().textContent).toContain("Codes remy")
  expect(await choose("Codes", "Keeps your day")).toEqual(["karan@example.com· Read and act", "karan@example.com· Read and act", "Remy· Read only"])
  expect(await choose("Keeps your day", "Handles mail")).toEqual([...mail, "Remy· Read only"])
  const run = vi.spyOn(page.source, "run")
  await page.press("Create Posty")
  const { agent } = run.mock.calls[0][0] as unknown as { agent: { project?: string } }
  expect(agent).toMatchObject({ name: "Posty", kind: "mail", role: "Handles mail", connections: { "gmail-1": "act", "gmail-2": "act", slack: "read" } })
  expect(agent.project).toBeUndefined()
  expect(agent).not.toHaveProperty("added")
})

it("keeps an account he added though the kind he left would have guessed it, and one he took away stays away", async () => {
  const page = await wanted()
  const { has, choose } = await kinds(page)
  await page.ask("Read my mail every morning, called Posty")
  await page.press("Remove hello@remy.example")
  await choose("Account", "GitHub")
  expect(await choose("Handles mail", "Codes")).toEqual(["HunchoBarney· Read only"])
  expect(await choose("Codes", "Helps out")).toEqual(["HunchoBarney· Read only"])
  expect(await choose("Helps out", "Handles mail")).toEqual(["karan@example.com· Read and act", "HunchoBarney· Read only"])
  await page.ask("Fix failing tests every night")
  expect(has()).toEqual(["karan@example.com· Read and act", "HunchoBarney· Read only"])
})

it("says a bot has no mail account when he makes it a mail bot without one", async () => {
  const page = await wanted((work) => { work.connections = work.connections.filter((c) => c.slug !== "gmail") })
  const { choose } = await kinds(page)
  await page.ask("Keep an eye on the letters, called Posty")
  expect(page.says()).toBeUndefined()
  await choose("Helps out", "Handles mail")
  expect(page.says()).toBe("Posty can’t read your mail until it has a mail account. Connect Gmail")
  await choose("Handles mail", "Helps out")
  expect(page.says()).toBeUndefined()
})

it.each([
  ["every account it had", { connections: { "gmail-1": "read", slack: "read" } }],
  ["what he changed", { access: { "gmail-1": "read", "gmail-2": null, slack: "read" } }],
] as const)("tells his accounts from its guesses in a draft that kept %s", async (_, edits) => {
  const page = await wanted()
  const { has, choose } = await kinds(page)
  await act(async () => page.client.words.set("new bot", { text: "Read my mail every morning, called Posty", edits }))
  expect(has()).toEqual(["karan@example.com· Read only", "Remy· Read only"])
  expect(await choose("Handles mail", "Helps out")).toEqual(["Remy· Read only"])
  expect(await choose("Helps out", "Handles mail")).toEqual(["karan@example.com· Read only", "Remy· Read only"])
})

it("says nothing about mail accounts until his apps are read", async () => {
  const { listed, says, ask } = await wanted((work) => { work.connections = [] }, true)
  await ask("Read my mail every morning")
  expect(says()).toBeUndefined()
  await listed()
  expect(says()).toContain("can’t read your mail")
})

it("offers Gmail to a mail bot when he has no mail account", async () => {
  const { press, says, send, ask } = await wanted((work) => { work.connections = work.connections.filter((c) => c.slug !== "gmail") })
  await ask("Read my mail every morning, called Posty")
  expect(says()).toBe("Posty can’t read your mail until it has a mail account. Connect Gmail")
  await press("Connect Gmail")
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "apps.connect", slug: "gmail" }))
})

it("gives a bot he already changed the Gmail he connects from there, and drops an account that is gone", async () => {
  const kept = (work: Work) => work.connections.filter((c) => c.slug !== "gmail")
  const { source, dialog, press, says, ask } = await wanted((work) => { work.connections = kept(work) })
  const now = (connections: Work["connections"], more: Partial<Work> = {}) => act(async () => {
    vi.spyOn(source, "read").mockReturnValue({ ...source.read(), ...more, connections })
    ;(source as unknown as { listeners: Set<() => void> }).listeners.forEach((tell) => tell())
  })
  await ask("Read my mail and Slack every morning, called Posty")
  await press("Remove Remy")
  expect(says()).toContain("can’t read your mail")
  const others = kept(source.read()), gmail = { id: "g", slug: "gmail", app: "Gmail", account: "new@example.com", status: "connected" as const, allowed: {} }
  await now([...others, gmail])
  expect(says()).toBeUndefined()
  expect(dialog().textContent).toContain("new@example.com· Read and act")
  expect(dialog().textContent).not.toContain("Remy· Read")
  await now([...others, { ...gmail, status: "needs_auth" }])
  expect(says()).toContain("Connect Gmail")
  await now([...others, gmail])
  await press("· Read and act")
  expect(dialog().textContent).toContain("new@example.com· Read only")
  await now(others)
  expect(dialog().textContent).not.toContain("new@example.com")
  expect(says()).toContain("Connect Gmail")
  await now([], { loading: true })
  expect(says()).toBeUndefined()
})
