import { useEffect, useState } from "react"
import { useTheme } from "next-themes"
import { MotionConfig } from "motion/react"
import { RemyClient } from "@/bridge/client"
import { MockBrain } from "@/bridge/mock"
import { withContactFixtures } from "@/bridge/mock-contacts"
import { type DeskScene, deskScenes, withMailDesk } from "@/bridge/mock-mail-desk"
import { HomeDither } from "@/components/home-dither"
import { useDither } from "@/lib/dither"
import { useClientFor } from "@/lib/use-client-for"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"
import { MailSide, MailView } from "@/views/mail"

const mock = new MockBrain()

/** Mail by itself in a frame the size the app gives it: ?desk=busy, and any other scene by name. With &shell, Home around it as it is today. */
export default function MailPreview() {
  const params = new URLSearchParams(location.search)
  const [scene, setScene] = useState<DeskScene>(deskScenes.some(([id]) => id === params.get("desk")) ? params.get("desk") as DeskScene : "busy")
  const { setTheme } = useTheme()
  const theme = params.get("theme")
  useEffect(() => { if (theme) setTheme(theme) }, [theme, setTheme])
  const client = useClientFor(() => {
    mock.setMode("live", "", "")
    return new RemyClient(withMailDesk(withContactFixtures(mock), scene))
  }, [scene])
  const dither = useDither()
  if (params.has("shell")) return <MotionConfig reducedMotion="user"><RemyProvider client={client}><div className="h-dvh"><Shell native={false} /></div></RemyProvider></MotionConfig>
  return (
    <MotionConfig reducedMotion="user">
      <RemyProvider client={client}>
        <div key={scene} data-shell="mail" className="relative isolate flex h-dvh min-h-0 bg-background text-foreground">
          {dither && <HomeDither />}
          <div className="w-[68px] shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col">
            <header className="flex h-[52px] shrink-0 items-center px-4">
              <select aria-label="Scene" className="h-6 rounded-md border bg-background px-1.5 text-small" value={scene} onChange={(e) => setScene(e.target.value as DeskScene)}>
                {deskScenes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </header>
            <div className="flex min-h-0 flex-1">
              <div className="w-[232px] shrink-0"><MailSide /></div>
              <main className="min-w-0 flex-1"><MailView /></main>
            </div>
          </div>
        </div>
      </RemyProvider>
    </MotionConfig>
  )
}
