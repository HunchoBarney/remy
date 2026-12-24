import { MockBrain } from "@/bridge/mock"
import { withBotFixtures } from "@/bridge/mock-bots"
import { withMailDesk } from "@/bridge/mock-mail-desk"
import { previewNotes } from "@/bridge/preview-notes"
import { whoopReading } from "@/bridge/mock-whoop"
import type { Bridge, Inbound, Outbound } from "@/bridge/types"
import { benchCore } from "./core"

/**
 * The benchmark's stand-in for the Mac and its brain: the preview's MockBrain, reached the way the Mac app reaches
 * Home (window.webkit.messageHandlers.remy in, window.remy.receive out), with its timings replaced by a profile.
 * A read's reply waits reads[type] ms; everything the Mac says on its own (hello's answers) waits mac ms. With `whoop`,
 * his WHOOP is connected, and its two answers wait that long.
 */
type Profile = { mac: number; reads: Record<string, number>; whoop?: { status: number; day: number } }
type Log = { t: number; dir: "out" | "in"; type: string; id?: string }

declare global {
  interface Window {
    __bench: { profile: Profile; log: Log[]; push(message: Inbound): void; brain: MockBrain; core?: ReturnType<typeof benchCore> }
  }
}

type Load = { quietly<T>(fn: () => T): T; loudly<T>(fn: () => T): T }
const load = (window as unknown as { __load?: Load }).__load
const quietly = <T,>(fn: () => T) => (load ? load.quietly(fn) : fn())
const loudly = <T,>(fn: () => T) => (load ? load.loudly(fn) : fn())

const profile: Profile = (window as unknown as { __benchProfile: Profile }).__benchProfile
const log: Log[] = []
const brain = new MockBrain()
const asked = new Map<string, string>()
const proto = MockBrain.prototype as unknown as { emit(message: Inbound, delay?: number): void }
const emit = proto.emit
proto.emit = function (this: MockBrain, message: Inbound, delay?: number) {
  const id = "id" in message ? (message.id as string | undefined) : undefined
  const read = id ? asked.get(id) : undefined
  if (id) asked.delete(id)
  quietly(() => emit.call(this, message, read ? profile.reads[read] ?? profile.mac : delay === undefined || delay < 300 ? profile.mac : delay))
}

const bench = window as unknown as { __benchNotes?: boolean; __benchBots?: boolean; __benchStill?: boolean; __benchMail?: boolean; __benchCore?: boolean; __benchGoal?: number }
const deliver = (heard: Inbound) => {
  const message = bench.__benchCore && heard.type === "features" ? { ...heard, types: [...heard.types, "core.v1", ...(profile.whoop ? ["whoop"] : [])] } : heard
  log.push({ t: performance.now(), dir: "in", type: message.type, id: "id" in message ? (message.id as string) : undefined })
  loudly(() => window.remy?.receive(message))
}
// bench/load.mjs also opens Notes, which the Mac serves over its own handler, and Bots, which the preview's bot
// fixtures answer; the open benchmark leaves both out.
// The in-use scenarios also open Mail, over a long Gmail, and the new app, over a stand-in for the brain's shared core.
// The still scenario: a Home with no running work and nothing waiting on a countdown.
if (bench.__benchStill) brain.data = { ...brain.data, runs: [], confirms: [] }
const bots: Bridge = bench.__benchBots ? withBotFixtures(brain, false) : brain
const bridge: Bridge = bench.__benchMail ? withMailDesk(bots, "long") : bots
const core = bench.__benchCore ? benchCore((message) => setTimeout(() => deliver(message), profile.mac), bench.__benchGoal) : undefined
bridge.subscribe(deliver)

const notes = bench.__benchNotes ? previewNotes() : undefined
if (notes) brain.data.settings.notes_session = "bench"

window.remyHomeKey = "bench-home"
window.webkit = {
  messageHandlers: {
    ...(notes && { remyNotes: { postMessage: ({ request }: { request: Parameters<typeof notes>[0] }) => notes(request) } }),
    remy: {
      postMessage(message: unknown) {
        const m = message as Outbound & { id?: string }
        log.push({ t: performance.now(), dir: "out", type: m.type, id: m.id })
        if (m.type === ("view.rendered" as string)) return
        if (core && String(m.type).startsWith("core.")) return quietly(() => core.receive(message as Parameters<typeof core.receive>[0]))
        if (profile.whoop && m.type === "whoop.status") return quietly(() => setTimeout(() => deliver({ type: "whoop", id: m.id, state: "connected" }), profile.whoop!.status))
        if (profile.whoop && m.type === "whoop.day") return quietly(() => setTimeout(() => deliver({ type: "whoop.day", id: m.id, ...whoopReading("connected") }), profile.whoop!.day))
        if (m.id && m.type in profile.reads) asked.set(m.id, m.type)
        void quietly(() => bridge.send(m))
      },
    },
  },
}

window.__bench = { profile, log, push: deliver, brain, core }
