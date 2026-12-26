import { useState } from "react"
import { MotionConfig } from "motion/react"
import { MockBrain } from "@/bridge/mock"
import { withBotFixtures } from "@/bridge/mock-bots"
import { withContactFixtures } from "@/bridge/mock-contacts"
import { withPhoneFixtures } from "@/bridge/mock-phone"
import { withWhoopFixtures } from "@/bridge/mock-whoop"
import { type DeskScene, deskScenes, withMailDesk } from "@/bridge/mock-mail-desk"
import { RemyClient } from "@/bridge/client"
import type { Bridge } from "@/bridge/types"
import { setHour } from "@/lib/clock"
import { useStartedClient } from "@/lib/use-started-client"
import { mailSlot } from "@/next/mail"
import { codeClient } from "@/bridge/code"
import { CodeHere } from "@/next/code/here"
import { codeHere } from "./code-here"
import { Route, type Place } from "@/next/route"
import { sayRefused } from "@/next/alerts"
import { NextShell, type MailSlot } from "@/next/shell"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { wordsOf } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { LiveGoals } from "./goal-live"
import { MailMain, MailSide } from "./mail"
import { actOnMail, inBox, mailOf, newest, onSent, reply, startMail, useMail } from "./mail-store"

const params = new URLSearchParams(location.search)
const state = params.get("state")
/** `?desk=busy`, or another scene by name, puts the real Mail screen over a stand-in Gmail in the Mail area. */
const desk = deskScenes.find(([id]) => id === params.get("desk"))?.[0] as DeskScene | undefined
// A morning by default: the day has the most in it.
if (params.get("hour") !== "now") setHour(Number(params.get("hour") ?? 8))

const mail: MailSlot = {
  Side: MailSide, Main: MailMain,
  useOpen: () => {
    const { mails, place } = useMail()
    const open = mails.find((m) => m.id === place.id) ?? mails.filter(inBox(place.box, place.account)).sort((a, b) => newest(b) - newest(a))[0]
    return open && { id: open.id, label: open.subject }
  },
  useOn: () => true,
  useWaiting: () => useMail().mails.filter((m) => m.box === "inbox" && m.reply === "yes").length,
}

/** The work model carries what runs and what needs a yes, so today's stand-ins for those stay out. */
const withoutWork = (bridge: Bridge): Bridge => ({
  ...bridge,
  send: (message) => bridge.send(message),
  subscribe: (listener) => bridge.subscribe((message) => { if (message.type !== "run" && message.type !== "confirm") listener(message) }),
})

/** `?goal` puts goals that move in Create. */
const goal = params.has("goal")
const Shell = ({ route }: { route: Route }) => <NextShell native={false} mail={desk ? mailSlot : mail} route={route} />

/** The whole app against stand-ins, for reacting to. Places are in the address, so any screen can be linked. */
export default function NextPreview() {
  const [source] = useState(() => {
    startMail(state === "empty")
    const work = new MockWork(state === "empty" ? "empty" : state === "offline" ? "offline" : "live", (about, text) => about.kind === "mail" ? actOnMail(about.id, text) : undefined)
    if (params.has("joins")) work.joins = Number(params.get("joins"))
    if (params.get("coders") === "none") for (const { id } of work.read().coders) void work.run({ type: "computer.remove", computer: id })
    // One draft, wherever he sends it from.
    work.answered = (request, text = wordsOf(request)) => { if (request.kind === "send" && mailOf("kitchen")?.draft) reply("kitchen", text ?? "") }
    onSent((id) => { if (id === "kitchen" && work.read().requests.some((r) => r.id === "r-mike")) void work.run({ type: "request.answer", request: "r-mike", yes: true }) })
    return work
  })
  const [route] = useState(() => {
    const [area, page, id] = location.hash.replace(/^#\/?/, "").split("/").map((p) => decodeURIComponent(p) || undefined)
    const route = new Route(area ? { area, page: page === "-" ? undefined : page, id } as Place : undefined)
    route.subscribe(() => { const p = route.read(); history.replaceState(null, "", "#/" + [p.area, p.page ?? (p.id && "-"), p.id].filter(Boolean).map((x) => encodeURIComponent(x!)).join("/")) })
    return route
  })
  const [client] = useState(() => {
    const mock = new MockBrain()
    mock.setMode(state === "empty" ? "empty" : state === "offline" ? "offline" : "live")
    const bridge = withoutWork(withBotFixtures(withContactFixtures(mock, state === "empty" ? "empty" : "default"), state === "empty"))
    return new RemyClient(withWhoopFixtures(withPhoneFixtures(desk ? withMailDesk(bridge, desk) : bridge, params.get("phone") ?? ""), params.get("whoop") ?? ""))
  })
  useStartedClient(client)
  source.carry = (file) => client.files.read(file.id)
  const [store] = useState(() => new WorkStore(goal ? new LiveGoals(source) : source, sayRefused(() => route, client), undefined, () => client.words))
  const [code] = useState(() => (import.meta.env.DEV && codeHere(params.get("code") ?? "")) || codeClient)
  return (
    <MotionConfig reducedMotion="user">
      <RemyProvider client={client}>
        <WorkProvider store={store}><CodeHere value={code}>
          <div className="grid h-dvh place-items-center bg-[var(--desk)] p-0 min-[1100px]:p-5">
            <div className="h-full max-h-[1040px] w-full max-w-[1680px] overflow-hidden min-[1100px]:rounded-[12px] min-[1100px]:shadow-[var(--window-shadow)]"><Shell route={route} /></div>
          </div>
        </CodeHere></WorkProvider>
      </RemyProvider>
    </MotionConfig>
  )
}
