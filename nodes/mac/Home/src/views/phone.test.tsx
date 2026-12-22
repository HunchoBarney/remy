// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Phone, PhoneCall, PhoneRequest } from "@/bridge/types"
import { CallDetail } from "@/components/call-detail"
import { CallNotice, ChatCalls, PhoneCards } from "@/components/phone-cards"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail, useDetail } from "@/lib/detail"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"
import { HomeStream } from "./home-stream"
import { SettingsView } from "./settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const AT = new Date(2026, 11, 21, 14, 0).getTime()
const unmounts: (() => void)[] = []
/** The parts the shell loads by itself, so a slow machine's first load isn't what a test waits for. */
beforeAll(() => Promise.all([
  import("./chat"), import("./tasks"), import("./inbox"), import("./activity"), import("./devices"), import("./settings"),
  import("@/components/phone-cards"), import("@/components/call-detail"), import("@/components/details"), import("@/components/plan-sheet"), import("@/components/feedback"),
]), 60_000)
beforeEach(() => { vi.useFakeTimers({ now: AT }) })
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  act(() => openDetail(null))
  localStorage.clear()
  vi.useRealTimers()
})

const call = (extra: Partial<PhoneCall> = {}): PhoneCall => ({ id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", purpose: "ask if you have a table for two", source_url: "https://www.example.com/contact", action: "shown-1", state: "asking", at: AT, ...extra })
const phone = (extra: Partial<Phone> = {}): Phone => ({ number: "+14155550100", owner_number: "+14155550134", owner_name: "Sam Rivera", callback_number: "+14155550134", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 12, calls: [], requests: [], ...extra })

function mount(node: ReactNode, start?: Phone, features = ["phone.v1"]) {
  const sent: Outbound[] = []
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  const push = (m: object) => act(async () => receive(m as Inbound))
  const of = <T extends Outbound["type"]>(type: T) => sent.filter((m): m is Extract<Outbound, { type: T }> => m.type === type)
  client.start()
  receive({ type: "settings", settings: { hotkey: "", apps: [] } })
  receive({ type: "features", types: features })
  receive({ type: "connection", state: "online" })
  if (start) receive({ type: "phone", id: of("phone.get")[0].id, phone: start })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}>{node}</RemyProvider></TooltipProvider></MotionConfig>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const find = (name: string) => [...document.querySelectorAll<HTMLElement>("button, input, [role=button]")].find((b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name)
  const get = (name: string) => {
    const found = find(name)
    expect(found, `Missing ${name}: ${document.body.textContent}`).toBeDefined()
    return found as HTMLButtonElement
  }
  const click = (name: string) => act(async () => get(name).click())
  const type = (name: string, text: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const submit = () => act(async () => { document.querySelector("form")!.requestSubmit() })
  const reply = (message: object, to: Outbound["type"]) => push({ ...message, id: of(to).at(-1)!.id })
  return { el, client, of, push, reply, find, get, click, type, submit, text: () => document.body.textContent! }
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function Details() {
  const detail = useDetail()
  return detail && <CallDetail id={detail.id} container={null} open />
}

describe("Home's phone cards", () => {
  it("shows a call under Needs you only once the server has a phone", async () => {
    const stream = <HomeStream go={() => {}} needsConnect={false} limit={2} />
    const off = mount(stream, undefined, [])
    await off.push({ type: "phone", phone: phone({ calls: [call()] }) })
    await off.push({ type: "feed", items: [] })
    await wait(50)
    expect(off.text()).not.toContain("Juniper Room")
    unmounts.splice(0).forEach((unmount) => unmount())
    const on = mount(stream, phone({ calls: [call()] }))
    await on.push({ type: "feed", items: [] })
    await vi.waitFor(async () => { await wait(20); expect(on.el.querySelector('[aria-label="Needs you"]')?.textContent).toContain("Juniper Room") })
  })

  it("says who, the number, why and where the number is from, and calls once for a double press", async () => {
    const { text, click, get, of, reply } = mount(<PhoneCards />, phone({ calls: [call()] }))
    for (const shown of ["Juniper Room", "(415) 555-0142", "“I'm calling to ask if you have a table for two.”", "from example.com"]) expect(text()).toContain(shown)
    await act(async () => { const button = get("Call"); button.click(); button.click() })
    expect(of("phone.call.answer")).toEqual([expect.objectContaining({ call: "c1", yes: true, action: "shown-1" })])
    expect(get("Calling…").disabled).toBe(true)
    await reply({ type: "phone.call", call: call({ state: "dialing" }) }, "phone.call.answer")
    await click("Hang up")
    expect(of("phone.call.stop")).toEqual([expect.objectContaining({ call: "c1" })])
  })

  it("tells Remy once that a call is on screen, with all it may ask and tell, and only while he can see it", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
    document.dispatchEvent(new Event("visibilitychange"))
    const starting = call({ state: "starting", find_out: "Whether there's a table inside", may_share: "That he's vegetarian" })
    const { text, of, push, reply } = mount(<PhoneCards />, phone({ calls: [starting] }))
    for (const shown of ["To find out: Whether there's a table inside", "May tell them: That he's vegetarian"]) expect(text()).toContain(shown)
    const before = of("phone.call.shown").length
    hidden.mockRestore()
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
    expect(before).toBe(0)
    expect(of("phone.call.shown")).toEqual([expect.objectContaining({ call: "c1" })])
    await reply({ type: "phone.call", call: { ...starting, starts_at: AT + 8_000 } }, "phone.call.shown")
    await push({ type: "phone.call", call: { ...starting, starts_at: AT + 8_000 } })
    expect(text()).toContain("Calling in 0:08")
    expect(of("phone.call.shown")).toHaveLength(1)
  })

  it("counts down where he can see it, and Cancel stops the call", async () => {
    const { text, click, of, reply } = mount(<PhoneCards />, phone({ calls: [call({ state: "starting", starts_at: AT + 10_000 })] }))
    expect(text()).toContain("Calling in 0:10")
    await wait(3_000)
    expect(text()).toContain("Calling in 0:07")
    await click("Cancel")
    expect(of("phone.call.answer")).toEqual([expect.objectContaining({ call: "c1", yes: false, action: "shown-1" })])
    await reply({ type: "phone.call", call: call({ state: "cancelled" }) }, "phone.call.answer")
    await wait(500)
    expect(text()).not.toContain("Juniper Room")
  })

  it("shows a warning, and calls a person only with the box ticked for these details", async () => {
    const asked = call({ kind: "contact", who: "Jordan Lee", source_url: undefined, consent: "needed", warning: "It's 9:40 pm there." })
    const { text, get, click, of, reply, push } = mount(<PhoneCards />, phone({ calls: [asked] }))
    expect(text()).toContain("It's 9:40 pm there.")
    expect(text()).toContain("Jordan Lee said yes to a call from my AI assistant")
    const box = () => document.querySelector<HTMLElement>('[role="checkbox"]')!
    expect(box().getAttribute("aria-checked")).toBe("false")
    expect(get("Call").disabled).toBe(true)
    await act(async () => box().click())
    await click("Call")
    expect(of("phone.call.answer")[0]).toMatchObject({ yes: true, consent: true, action: "shown-1" })
    await reply({ type: "error", error: "changed" }, "phone.call.answer")
    await push({ type: "phone.call", call: { ...asked, action: "shown-2", number: "+14155550199" } })
    expect(text()).toContain("(415) 555-0199")
    expect(text()).toContain("This call's details changed. Check them again.")
    expect(box().getAttribute("aria-checked")).toBe("false")
    expect(get("Call").disabled).toBe(true)
  })

  it("passes his answer to a live question once, and stops taking one when its time is up", async () => {
    const live = call({ state: "live", answered_at: AT - 5_000, questions: [{ id: "q1", text: "Is 7:30 OK?", expires_at: AT + 30_000 }, { id: "q2", text: "Inside or out?", expires_at: AT + 4_000 }] })
    const { text, type, submit, of, reply, find } = mount(<PhoneCards />, phone({ calls: [live] }))
    expect(text()).toContain("0:05")
    expect(text()).toContain("0:30 left")
    await type("Answer: Is 7:30 OK?", "  Yes, book it ")
    await submit()
    await submit()
    expect(of("phone.call.reply")).toEqual([expect.objectContaining({ call: "c1", question: "q1", text: "Yes, book it" })])
    await reply({ type: "phone.call", call: live }, "phone.call.reply")
    expect(text()).toContain("You said: Yes, book it")
    await wait(5_000)
    expect(text()).toContain("Not answered in time")
    expect(find("Answer: Inside or out?")).toBeUndefined()
  })

  it("shows the result first, and adds a follow-up to his to-dos once", async () => {
    const done = call({ state: "done", outcome: "answered", ended_at: AT, seconds: 48, summary: "Booked for 7:30.", follow_ups: ["Tell Maya it's 7:30"] })
    const { client, text, get, click, of, push, reply } = mount(<PhoneCards />, phone({ calls: [done] }))
    await push({ type: "tasks", id: of("tasks.get").at(-1)!.id, lists: [{ id: "remy", name: "Remy", source: "remy", account: "", writable: true }], tasks: [] })
    expect(client.state.tasks?.lists).toHaveLength(1)
    expect(text().indexOf("Booked for 7:30.")).toBeLessThan(text().indexOf("Tell Maya"))
    await act(async () => { const add = get("Add to to-dos: Tell Maya it's 7:30"); add.click(); add.click() })
    expect(of("tasks.create")).toEqual([expect.objectContaining({ dedupe: true, task: expect.objectContaining({ list: "remy", title: "Tell Maya it's 7:30" }) })])
    await reply({ type: "ok" }, "tasks.create")
    expect(get("In your to-dos: Tell Maya it's 7:30").disabled).toBe(true)
    await click("Done")
    await wait(500)
    expect(text()).not.toContain("Juniper Room")
  })

  it("says plainly when they turned the call down", () => {
    const { text } = mount(<PhoneCards />, phone({ calls: [call({ state: "done", outcome: "declined", ended_at: AT, summary: "They hung up." })] }))
    expect(text()).toContain("They didn't want to talk to an AI. Remy won't call this number again.")
  })

  it("approves exactly the request shown, and drops one that ran out", async () => {
    const request = (id: string, seconds: number): PhoneRequest => ({ id, call: "c1", prompt: `Send Alex: ${id}`, app: "Mail", kind: "send", expires_at: AT + seconds * 1000 })
    const { text, of, get, click } = mount(<PhoneCards />, phone({ requests: [request("first", 90), request("second", 5)] }))
    expect(text()).toContain("Expires in 1:30")
    await click("Approve")
    expect(get("Approving…").disabled).toBe(true)
    expect(of("phone.request.answer")).toEqual([expect.objectContaining({ request: "first", yes: true })])
    await wait(6_000)
    await wait(500)
    expect(text()).not.toContain("Send Alex: second")
    expect(text()).toContain("Send Alex: first")
  })

  it("can't place a call while offline or paused, but still cancels while paused", async () => {
    const { get, push } = mount(<PhoneCards />, phone({ calls: [call()] }))
    await push({ type: "paused", paused: true })
    expect([get("Call").disabled, get("Cancel").disabled]).toEqual([true, false])
    await push({ type: "connection", state: "offline" })
    expect([get("Call").disabled, get("Cancel").disabled]).toEqual([true, true])
  })
})

describe("a call while he's elsewhere", () => {
  const go = (page: string) => act(async () => { document.querySelector<HTMLElement>(`nav[aria-label="Sections"] [aria-label="${page}"]`)!.click() })
  const settle = async (ready: () => unknown) => { await vi.waitFor(async () => { await wait(20); expect(ready()).toBeTruthy() }) }
  const notice = () => document.querySelector<HTMLElement>('[aria-label="Phone calls"]')
  const card = () => document.querySelector<HTMLElement>('[aria-label="Phone call: Juniper Room"]')

  it("is one line he can cancel on every page but Home and Chat, where it's the card", async () => {
    const { of, click, reply } = mount(<Shell native={false} />, phone({ calls: [call({ state: "starting", starts_at: AT + 50_000 })] }))
    await settle(card)
    expect(notice()).toBeNull()
    for (const page of ["Tasks", "Inbox", "Activity", "Devices", "Settings"]) {
      await go(page)
      await settle(notice)
      expect(notice()!.textContent).toMatch(/Juniper Room\(415\) 555-0142· Calling in 0:\d\d/)
      expect(card()).toBeNull()
    }
    await go("Chat")
    await settle(card)
    expect(notice()).toBeNull()
    await go("Tasks")
    await settle(notice)
    await click("Cancel the call to Juniper Room")
    expect(of("phone.call.answer")).toEqual([expect.objectContaining({ call: "c1", yes: false, action: "shown-1" })])
    await reply({ type: "phone.call", call: call({ state: "cancelled" }) }, "phone.call.answer")
    await wait(500)
    expect(notice()).toBeNull()
  })

  it("has nothing on any page without phone.v1", async () => {
    const { push } = mount(<Shell native={false} />, undefined, [])
    await push({ type: "phone", phone: phone({ calls: [call({ state: "live", answered_at: AT })] }) })
    for (const page of ["Tasks", "Chat"]) {
      await go(page)
      await wait(100)
      expect([notice(), card()]).toEqual([null, null])
    }
  })

  it("hangs up from the line, and says when they need an answer", async () => {
    const { of, click, push } = mount(<CallNotice />, phone({ calls: [call({ state: "live", answered_at: AT - 45_000 })] }))
    expect(notice()!.textContent).toContain("· On the call · 0:45")
    await push({ type: "phone.call", call: call({ state: "live", answered_at: AT - 45_000, questions: [{ id: "q1", text: "Is 7:30 OK?", expires_at: AT + 30_000 }] }) })
    expect(notice()!.textContent).toContain("· Needs your answer · 0:30")
    await click("Hang up on Juniper Room")
    expect(of("phone.call.stop")).toEqual([expect.objectContaining({ call: "c1" })])
  })

  it("opens from the line, where he can check it and say yes", async () => {
    const asked = call({ kind: "contact", who: "Jordan Lee", consent: "needed", warning: "It's 9:40 pm there." })
    const { get, click, of } = mount(<><CallNotice /><Details /></>, phone({ calls: [asked] }))
    await click("Phone call: Jordan Lee. Needs your yes")
    const dialog = document.querySelector("[data-detail-card]")!
    for (const shown of ["(415) 555-0142", "“I'm calling to ask if you have a table for two.”", "It's 9:40 pm there."]) expect(dialog.textContent).toContain(shown)
    expect(get("Call").disabled).toBe(true)
    await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click())
    await click("Call")
    expect(of("phone.call.answer")).toEqual([expect.objectContaining({ call: "c1", yes: true, consent: true, action: "shown-1" })])
  })

  it("keeps in Chat the result of a call he watched, but not one from before", async () => {
    const before = call({ id: "c0", who: "Maple Street Dental", state: "done", outcome: "answered", ended_at: AT, summary: "Moved the cleaning." })
    const { text, push } = mount(<ChatCalls />, phone({ calls: [call({ state: "live", answered_at: AT }), before] }))
    expect(text()).not.toContain("Moved the cleaning.")
    await push({ type: "phone.call", call: call({ state: "done", outcome: "answered", ended_at: AT, summary: "Booked for 7:30." }) })
    expect(text()).toContain("Booked for 7:30.")
  })
})

describe("a call's details", () => {
  it("shows what the other side said as text only", async () => {
    const said = '<img src=x onerror="alert(1)"> [pay](https://evil.example) https://evil.example/pay'
    const done = call({ who: said, state: "done", outcome: "answered", ended_at: AT, summary: said, follow_ups: [said], source_url: "javascript:alert(1)" })
    const { reply } = mount(<Details />, phone({ calls: [done] }))
    await act(async () => openDetail({ kind: "call", id: "c1" }))
    expect(document.querySelector("[aria-busy]")).not.toBeNull()
    await reply({ type: "phone.call", call: { ...done, transcript: [{ who: "them", text: said, at: AT }, { who: "remy", text: "No thanks.", at: AT + 1 }] } }, "phone.call.get")
    const card = document.querySelector("[data-detail-card]")!
    expect(card.querySelector("ol")!.textContent).toContain(said)
    expect(card.querySelector("ol")!.textContent).toContain("Remy2:00 PMNo thanks.")
    expect(card.querySelectorAll("img, a")).toHaveLength(0)
    expect(card.textContent).not.toContain("from ")
  })

  it("deletes a call after a yes, and closes", async () => {
    const { click, of, push } = mount(<Details />, phone({ calls: [call({ state: "done", outcome: "answered", ended_at: AT })] }))
    await act(async () => openDetail({ kind: "call", id: "c1" }))
    await click("Delete…")
    expect(of("phone.call.delete")).toHaveLength(0)
    await click("Delete")
    expect(of("phone.call.delete")).toEqual([expect.objectContaining({ call: "c1" })])
    await push({ type: "ok", id: of("phone.call.delete")[0].id })
    await wait(500)
    expect(document.querySelector("[data-detail-card]")).toBeNull()
  })
})

describe("Settings → Phone", () => {
  const settings = <SettingsView section="phone" />

  it("isn't there without phone.v1", () => {
    const { find } = mount(settings, undefined, [])
    expect(find("Phone")).toBeUndefined()
    expect(find("Voice")).toBeDefined()
  })

  it("leads with what's missing, and won't call him until it's there", async () => {
    const { text, get, push } = mount(settings, phone({ owner_number: undefined, pin_set: false }))
    expect(text()).toContain("Remy refuses every call until you add your number and a PIN")
    expect(get("Call me now").disabled).toBe(true)
    await push({ type: "phone", phone: phone() })
    expect(text()).not.toContain("Remy refuses every call")
    expect(get("Call me now").disabled).toBe(false)
  })

  it("rings him once", async () => {
    const { get, of, reply } = mount(settings, phone())
    await act(async () => { const ring = get("Call me now"); ring.click(); ring.click() })
    expect(of("phone.ring")).toHaveLength(1)
    await reply({ type: "phone.call", call: call({ kind: "you", who: "You", state: "dialing" }) }, "phone.ring")
    expect(get("Calling you…").disabled).toBe(true)
  })

  it("checks a new PIN here, sends it once and clears it whatever the answer", async () => {
    const { client, text, type, click, submit, of, reply } = mount(settings, phone({ pin_set: false }))
    const fields = () => [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].map((i) => i.value)
    await click("Set PIN")
    for (const [pin, again, problem] of [["123456", "123456", "too easy"], ["27491", "27491", "6 to 10 digits"], ["274915", "274916", "don't match"]]) {
      await type("New PIN", pin)
      await type("New PIN again", again)
      await submit()
      expect(text()).toContain(problem)
    }
    expect(of("phone.set")).toHaveLength(0)
    await type("New PIN again", "274915")
    await submit()
    await submit()
    expect(of("phone.set").map((m) => m.changes)).toEqual([{ pin: "274915" }])
    expect(fields()).toEqual(["", ""])
    await reply({ type: "error", error: "weak_pin" }, "phone.set")
    expect(fields()).toEqual(["", ""])
    expect(text()).toContain("too easy to guess")
    await type("New PIN", "274915")
    await type("New PIN again", "274915")
    await submit()
    await reply({ type: "phone", phone: phone() }, "phone.set")
    await wait(300)
    expect(fields()).toEqual([])
    expect(document.documentElement.outerHTML + JSON.stringify([client.state, client.phone.snapshot(), { ...localStorage }])).not.toContain("274915")
  })

  it("needs a name and a callback number before Remy calls businesses, and suggests his own number", async () => {
    const { get, click, submit, of, reply, push, text } = mount(settings, phone({ owner_name: undefined, callback_number: undefined, calls_for_you: false }))
    const businesses = "Let Remy call businesses for me"
    expect(get(businesses).disabled).toBe(true)
    expect(text()).toContain("Given to the businesses Remy calls")
    await click("Callback number: add")
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Callback number"]')!.value).toBe("(415) 555-0134")
    await submit()
    expect(of("phone.set")[0].changes).toEqual({ callback_number: "+14155550134" })
    await reply({ type: "phone", phone: phone({ owner_name: undefined, calls_for_you: false }) }, "phone.set")
    expect(get(businesses).disabled).toBe(true)
    await push({ type: "phone", phone: phone({ calls_for_you: false }) })
    expect(get(businesses).disabled).toBe(false)
  })

  it("turns a switch at once, and back with the reason when Remy refuses", async () => {
    const { get, click, of, reply, text } = mount(settings, phone({ calls_for_you: false }))
    const businesses = "Let Remy call businesses for me"
    await click(businesses)
    expect(of("phone.set")[0].changes).toEqual({ calls_for_you: true })
    expect(get(businesses).getAttribute("aria-checked")).toBe("true")
    await reply({ type: "error", error: "need_callback" }, "phone.set")
    expect(get(businesses).getAttribute("aria-checked")).toBe("false")
    expect(text()).toContain("Add the callback number first.")
  })

  it("takes only a US number for his, written the way it's read, and never Remy's own", async () => {
    const { click, type, submit, of, reply, text } = mount(settings, phone({ owner_number: undefined }))
    await click("Your number: add")
    await type("Your number", "(415) 555-0100")
    await submit()
    expect(text()).toContain("That's Remy's own number.")
    await type("Your number", "+44 20 7946 0123")
    await submit()
    expect(text()).toContain("Use a US number with 10 digits, like (415) 555-0134.")
    expect(text()).not.toMatch(/country code/i)
    expect(of("phone.set")).toHaveLength(0)
    await type("Your number", "4155550134")
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Your number"]')!.value).toBe("(415) 555-0134")
    await submit()
    expect(of("phone.set")[0].changes).toEqual({ owner_number: "+14155550134" })
    await reply({ type: "error", error: "bad_number" }, "phone.set")
    expect(text()).toContain("Use a US number with 10 digits, like (415) 555-0134.")
  })

  it("keeps both ends of quiet hours when he changes one right after the other", async () => {
    const { type, of, reply } = mount(settings, phone())
    const leave = (name: string) => act(async () => { document.querySelector(`input[aria-label="${name}"]`)!.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })
    await type("Quiet from", "21:00")
    await leave("Quiet from")
    await type("Quiet until", "07:30")
    await leave("Quiet until")
    expect(of("phone.set").map((m) => m.changes)).toEqual([{ quiet: { from: "21:00", to: "08:00" } }])
    await reply({ type: "phone", phone: phone({ quiet: { from: "21:00", to: "08:00" } }) }, "phone.set")
    expect(of("phone.set").map((m) => m.changes)[1]).toEqual({ quiet: { from: "21:00", to: "07:30" } })
  })

  it("says it's locked until when, and unlocks", async () => {
    const { text, click, of, reply } = mount(settings, phone({ locked_until: AT + 600_000 }))
    expect(text()).toContain("Locked after too many wrong PINs · until 2:10 PM")
    await click("Unlock")
    expect(of("phone.set")[0].changes).toEqual({ unlock: true })
    await reply({ type: "phone", phone: phone() }, "phone.set")
    expect(text()).not.toContain("Locked after")
  })

  it("opens a past call from its row, and says so when there are none", async () => {
    const { get, push, text } = mount(<>{settings}<Details /></>, phone({ calls: [call({ state: "done", outcome: "answered", summary: "Booked.", ended_at: AT })] }))
    const row = get("Juniper Room, 2:00 PM. Answered")
    await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(document.querySelector("[data-detail-card]")!.textContent).toContain("Booked.")
    await push({ type: "phone", phone: phone() })
    expect(text()).toContain("No calls yet")
  })

  it("never writes a call or a number to the saved Home", async () => {
    const { push } = mount(settings, phone({ calls: [call()] }))
    await push({ type: "feed", items: [] })
    await wait(5_000)
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/Juniper Room|5550134|5550142/)
  })
})
