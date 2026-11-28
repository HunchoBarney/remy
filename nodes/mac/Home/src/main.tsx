import { StrictMode, useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import { MotionConfig } from "motion/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { RemyClient } from "@/bridge/client"
import { MockBrain, type MockMode } from "@/bridge/mock"
import { isNative, nativeBridge } from "@/bridge/native"
import { RemyProvider } from "@/state"
import { Shell } from "@/shell"
import { PreviewBar } from "@/preview"
import { MenuBarStill } from "@/components/next-up"
import { HomeDither } from "@/components/home-dither"
import { FireTvScreen, tvGuideFrames } from "@/components/fire-tv-guide"
import { setHour as setClockHour } from "@/lib/clock"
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
  return (
    <RemyProvider client={client}>
      <div className="h-dvh"><Shell native /></div>
    </RemyProvider>
  )
}

const mock = new MockBrain()

function PreviewApp() {
  const params = new URLSearchParams(location.search)
  const [mode, setMode] = useState<MockMode>((params.get("state") as MockMode) ?? "live")
  const [reduce, setReduce] = useState(params.has("reduce"))
  const [hour, setHourState] = useState(params.get("hour") ?? "now")
  const [epoch, setEpoch] = useState(0)
  const client = useClientFor(() => {
    setClockHour(hour === "now" ? null : Number(hour))
    mock.setMode(mode)
    return new RemyClient(mock)
  }, [epoch])
  const changeHour = (next: string) => {
    setHourState(next)
    setEpoch((e) => e + 1)
  }
  const change = (next: MockMode) => {
    setMode(next)
    setEpoch((e) => e + 1)
  }
  if (params.get("still") === "dither") return <div className="relative isolate w-[2400px]" style={{ height: Number(params.get("h") ?? 340) }}><HomeDither still theme={params.get("theme") === "dark" ? "dark" : "light"} scale={Number(params.get("scale") ?? 3.2)} /></div>
  if (params.get("still") === "tv-guide") return <div className="w-[480px]"><FireTvScreen shot={tvGuideFrames[params.get("frame") === "adb-debugging" ? "adb-debugging" : "about-x7"]} /></div>
  if (params.get("still") === "menubar") return <RemyProvider client={client}><MenuBarStill /></RemyProvider>
  return (
    <MotionConfig reducedMotion={reduce ? "always" : "user"}>
      <RemyProvider client={client}>
        <div className="flex min-h-dvh flex-col items-center gap-4 bg-[var(--desk)] px-4 py-4 transition-colors duration-300">
          <PreviewBar mock={mock} mode={mode} setMode={change} reduce={reduce} setReduce={setReduce} hour={hour} setHour={changeHour} />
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
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
      <TooltipProvider delayDuration={500}>
        {isNative() ? <NativeApp /> : <PreviewApp />}
        <Toaster position="bottom-center" closeButton={false} />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>
)
