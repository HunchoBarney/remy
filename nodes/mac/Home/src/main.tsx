import { lazy, StrictMode, Suspense, useEffect, useLayoutEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import { MotionConfig } from "motion/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { RemyClient } from "@/bridge/client"
import { codeClient } from "@/bridge/code"
import { MockBrain, scanScenes, type MockMode } from "@/bridge/mock"
import { withBotFixtures } from "@/bridge/mock-bots"
import { withContactFixtures } from "@/bridge/mock-contacts"
import { mailScenes } from "@/bridge/mock-mail"
import { isNative, nativeBridge } from "@/bridge/native"
import { RemyProvider } from "@/state"
import { Shell } from "@/shell"
import { NotificationPreview, PreviewBar } from "@/preview"
import { mockMailOffers } from "@/bridge/mock-mail"
import { MenuBarStill } from "@/components/next-up"
import { HomeDither } from "@/components/home-dither"
import { clock as clockNow, setHour as setClockHour } from "@/lib/clock"
import { openDetail } from "@/lib/detail"
import "./index.css"

function useClientFor(make: () => RemyClient, deps: unknown[]) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const client = useMemo(make, deps)
  useEffect(() => {
    client.start()
    return () => client.dispose()
  }, [client])
  return client
}

function NativeApp() {
  const client = useClientFor(() => new RemyClient(nativeBridge()), [])
  useLayoutEffect(() => codeClient.bindHome(client), [client])
  return (
    <RemyProvider client={client}>
      <MotionConfig reducedMotion="user">
        <div className="h-dvh"><Shell native /></div>
      </MotionConfig>
    </RemyProvider>
  )
}

const mock = isNative() ? null : new MockBrain()
const DayPreview = import.meta.env.MODE === "day-strip" ? lazy(() => import("./day-preview")) : null

function PreviewApp({ mock }: { mock: MockBrain }) {
  const params = new URLSearchParams(location.search)
  const [mode, setMode] = useState<MockMode>((params.get("state") as MockMode) ?? "live")
  const [reduce, setReduce] = useState(params.has("reduce"))
  const [hour, setHourState] = useState(params.get("hour") ?? "now")
  const [alert, setAlert] = useState(() => {
    const scene = params.get("alert")
    return scene === "travel" || scene === "bill" || scene === "invite" ? scene : ""
  })
  const [mail, setMail] = useState(() => {
    const scene = params.get("mail") ?? params.get("alert")
    return mailScenes.some(([id]) => id === scene) ? scene! : ""
  })
  const [scan, setScan] = useState(() => {
    const scene = params.get("scan")
    return scanScenes.some(([id]) => id === scene) ? scene! : ""
  })
  const [epoch, setEpoch] = useState(0)
  const client = useClientFor(() => {
    if (DayPreview) setClockHour(14, 0)
    else setClockHour(hour === "now" ? null : Number(hour))
    mock.setMode(mode, mail, scan)
    const scene = params.get("contacts")
    const contacts = withContactFixtures(mock, scene === "denied" || scene === "unavailable" ? scene : mode === "worst" ? "long" : mode === "empty" ? "empty" : "default")
    return new RemyClient(withBotFixtures(contacts, mode === "empty", params.get("schedules") !== "off"))
  }, [epoch])
  const changeHour = (next: string) => {
    setHourState(next)
    setEpoch((e) => e + 1)
  }
  if (DayPreview) return <RemyProvider client={client}><Suspense><DayPreview /></Suspense></RemyProvider>
  const change = (next: MockMode) => {
    setMode(next)
    setEpoch((e) => e + 1)
  }
  const changeMail = (scene: string) => {
    const url = new URL(location.href)
    if (scene) url.searchParams.set("mail", scene)
    else url.searchParams.delete("mail")
    history.replaceState(null, "", url)
    openDetail(null)
    setMail(scene)
    setEpoch((e) => e + 1)
  }
  const changeScan = (scene: string) => {
    const url = new URL(location.href)
    if (scene) url.searchParams.set("scan", scene)
    else url.searchParams.delete("scan")
    history.replaceState(null, "", url)
    setScan(scene)
    setEpoch((e) => e + 1)
  }
  if (params.get("still") === "dither") return <div className="relative isolate w-[2400px]" style={{ height: Number(params.get("h") ?? 340) }}><HomeDither still theme={params.get("theme") === "dark" ? "dark" : "light"} scale={Number(params.get("scale") ?? 3.2)} /></div>
  if (params.get("still") === "menubar") return <RemyProvider client={client}><MenuBarStill /></RemyProvider>
  if (params.get("gallery") === "notes") return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <RemyProvider client={client}><div className="h-dvh"><Shell native={false} /></div></RemyProvider>
    </MotionConfig>
  )
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <RemyProvider client={client}>
        <div className="flex min-h-dvh flex-col items-center gap-4 bg-[var(--desk)] px-4 py-4 transition-colors duration-300">
          {alert && (() => {
            const offer = mockMailOffers(alert, clockNow())[0]
            return offer && <NotificationPreview scene={alert} title={offer.title} detail={offer.detail} onClose={() => setAlert("")} onOpen={() => { setAlert(""); openDetail({ kind: "suggestion", id: offer.id }) }} />
          })()}
          <PreviewBar mock={mock} mode={mode} setMode={change} reduce={reduce} setReduce={setReduce} hour={hour} setHour={changeHour} mail={mail} setMail={changeMail} scan={scan} setScan={changeScan} />
          <div className="h-[min(720px,calc(100dvh-120px))] min-h-[560px] w-full max-w-[1080px] overflow-hidden rounded-[12px] shadow-[var(--window-shadow)]" key={epoch}>
            <Shell native={false} />
          </div>
        </div>
      </RemyProvider>
    </MotionConfig>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme={isNative() ? "system" : "light"} enableSystem disableTransitionOnChange>
      <TooltipProvider delayDuration={500}>
        {mock ? <PreviewApp mock={mock} /> : <NativeApp />}
        <Toaster position="bottom-center" closeButton={false} />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>
)
