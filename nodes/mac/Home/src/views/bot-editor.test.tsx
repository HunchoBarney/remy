// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Bot, BotCommand, Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { BotEditor, routine } from "./bot-editor"
import { BOT_TEMPLATES } from "../../../../../brain/src/bot-templates"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach(fn => fn()))

const plan = BOT_TEMPLATES.find(t => t.id === "plan-my-day")!

async function setup(features: string[], bots: Bot[] = [], existing?: Bot) {
  const sent: Outbound[] = []
  let emit: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { emit = fn; return () => {} } })
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  let closed: string | undefined | null = null
  cleanup.push(() => { act(() => root.unmount()); host.remove(); client.dispose() })
  client.start()
  const push = (message: Inbound) => act(() => emit(message))
  push({ type: "features", types: features })
  push({ type: "connection", state: "online" })
  await act(async () => {
    const load = client.bots()
    emit({ type: "bots", id: sent.at(-1)!.id, revision: 1, tracking: false, history: [], bots })
    await load
  })
  act(() => root.render(<RemyProvider client={client}><BotEditor existing={existing} close={(id) => { closed = id }} /></RemyProvider>))
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === name)
  const option = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Start from"] button')].find(b => b.textContent?.trim() === name)!
  const field = <T extends Element>(selector: string) => document.querySelector<T>(selector)!
  const consent = () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')
  const saved = () => sent.filter((m): m is Extract<Outbound, { type: "bots.change" }> => m.type === "bots.change").map(m => m.command as Extract<BotCommand, { op: "save" }>)
  const change = (el: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }))
  })
  return { push, sent, button, option, field, consent, saved, change, closed: () => closed }
}

it("starts a bot from a template, sets its time with explicit consent, and saves that time", async () => {
  const ui = await setup(["bots.v1", "bots.schedule"])
  act(() => ui.option("Plan my day").click())
  expect(ui.field<HTMLInputElement>("input[maxlength='48']").value).toBe("Plan my day")
  expect(ui.field<HTMLTextAreaElement>("textarea").value).toBe(plan.draft.instructions)
  expect(ui.field<HTMLSelectElement>("select").value).toBe("timed")
  expect(ui.field<HTMLInputElement>("input[type=time]").value).toBe("08:00")
  expect(document.body.textContent).toContain("while your Mac is on; uses your Remy budget.")
  expect(ui.consent()?.getAttribute("aria-checked")).toBe("false")
  expect(ui.button("Create bot")!.disabled).toBe(true)
  act(() => ui.consent()!.click())
  expect(ui.button("Create bot")!.disabled).toBe(false)
  ui.change(ui.field<HTMLInputElement>("input[type=time]"), "07:15")
  expect(ui.consent()?.getAttribute("aria-checked")).toBe("false")
  expect(ui.button("Create bot")!.disabled).toBe(true)
  act(() => ui.consent()!.click())
  await act(async () => ui.button("Create bot")!.click())
  const [save] = ui.saved()
  expect(save.op).toBe("save")
  expect(save.bot).toMatchObject({ name: "Plan my day", trigger: "daily", time: 7 * 60 + 15, tasks: "ask", calendar: "ask", instructions: plan.draft.instructions })
  expect(save.consent).toBe(true)
  expect(document.body.textContent).toContain("more than an hour after that, it waits until you open Bots")
})

it("without schedules a template stays visit-only: no time option and no time saved", async () => {
  const ui = await setup(["bots.v1"], [{ ...plan.draft, id: "p", version: 1, paused: false }])
  act(() => ui.option("Plan my day").click())
  expect(ui.field<HTMLInputElement>("input[maxlength='48']").value).toBe("Plan my day 2")
  expect(ui.field<HTMLSelectElement>("select").value).toBe("visit")
  expect([...ui.field<HTMLSelectElement>("select").options].map(o => o.value)).toEqual(["manual", "visit"])
  expect(ui.consent()).toBeNull()
  await act(async () => ui.button("Create bot")!.click())
  expect(ui.saved()[0].bot).not.toHaveProperty("time")
  expect(ui.saved()[0].bot.trigger).toBe("daily")
})

it("Blank clears a template, and choosing a daily visit or on-demand run takes a bot off its schedule", async () => {
  const existing: Bot = { ...plan.draft, id: "p", version: 3, paused: false, time: 9 * 60 }
  const ui = await setup(["bots.v1", "bots.schedule"], [existing], existing)
  expect(document.querySelector('[aria-label="Start from"]')).toBeNull()
  expect(ui.consent()?.getAttribute("aria-checked")).toBe("true")
  act(() => ui.consent()!.click())
  expect(ui.consent()?.getAttribute("aria-checked")).toBe("false")
  expect(ui.button("Save changes")!.disabled, "unticking withdraws consent").toBe(true)
  ui.change(ui.field<HTMLSelectElement>("select"), "visit")
  expect(ui.consent()).toBeNull()
  await act(async () => ui.button("Save changes")!.click())
  expect(ui.saved()[0]).toMatchObject({ op: "save", edit: "p", version: 3 })
  expect(ui.saved()[0].bot).not.toHaveProperty("time")
  expect(ui.saved()[0]).not.toHaveProperty("consent")

  const fresh = await setup(["bots.v1", "bots.schedule"])
  act(() => fresh.option("Status update").click())
  act(() => fresh.option("Blank").click())
  expect(document.querySelectorAll("textarea")[1].value).toBe("")
})

it("clicking the chip that is already chosen keeps the draft", async () => {
  const ui = await setup(["bots.v1", "bots.schedule"])
  act(() => ui.option("Plan my day").click())
  ui.change(ui.field<HTMLInputElement>("input[maxlength='48']"), "Mornings")
  act(() => ui.option("Plan my day").click())
  expect(ui.field<HTMLInputElement>("input[maxlength='48']").value).toBe("Mornings")
  expect(ui.field<HTMLTextAreaElement>("textarea").value).toBe(plan.draft.instructions)
  act(() => ui.option("Blank").click())
  ui.change(ui.field<HTMLInputElement>("input[maxlength='48']"), "Mine")
  act(() => ui.option("Blank").click())
  expect(ui.field<HTMLInputElement>("input[maxlength='48']").value).toBe("Mine")
})

it("unchecking consent on a scheduled bot holds Save until it is given again", async () => {
  const existing: Bot = { ...plan.draft, id: "p", version: 3, paused: false, time: 9 * 60 }
  const ui = await setup(["bots.v1", "bots.schedule"], [existing], existing)
  expect(ui.button("Save changes")!.disabled).toBe(false)
  act(() => ui.consent()!.click())
  expect(ui.consent()?.getAttribute("aria-checked")).toBe("false")
  expect(ui.button("Save changes")!.disabled).toBe(true)
  act(() => ui.consent()!.click())
  expect(ui.button("Save changes")!.disabled).toBe(false)
})

it("routine labels name the schedule", () => {
  const base = { ...plan.draft, trigger: "daily" as const }
  expect(routine({ ...base, trigger: "manual", time: undefined })).toBe("On demand")
  expect(routine({ ...base, time: undefined })).toBe("Daily, when you open Bots")
  expect(routine({ ...base, time: 8 * 60 })).toMatch(/^Daily at 8:00/)
})

it("an open Home loads its bots again when the schedule changed them, and ignores a stale notice", async () => {
  const ui = await setup(["bots.v1"])
  const loads = () => ui.sent.filter(m => m.type === "bots.get").length
  const before = loads()
  ui.push({ type: "bots.changed", revision: 1 })
  expect(loads()).toBe(before)
  ui.push({ type: "bots.changed", revision: 2 })
  expect(loads()).toBe(before + 1)
})
