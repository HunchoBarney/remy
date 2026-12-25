import { lazy, StrictMode, Suspense } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import { MotionConfig } from "motion/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { RemyClient } from "@/bridge/client"
import { codeClient } from "@/bridge/code"
import { isNative, nativeBridge } from "@/bridge/native"
import type { Bridge } from "@/bridge/types"
import { afterHome } from "@/components/later"
import { RemyProvider } from "@/state"
import { ChosenShell, loadChosen } from "@/next/chosen"
import "./index.css"

/** Made once, outside React: the Mac's messages reach only the last one made. */
const bridge = isNative() ? nativeBridge() : null
const client = bridge && new RemyClient(bridge)

function NativeApp({ bridge, client }: { bridge: Bridge; client: RemyClient }) {
  return (
    <RemyProvider client={client}>
      <MotionConfig reducedMotion="user">
        <div className="h-dvh"><ChosenShell bridge={bridge} native /></div>
      </MotionConfig>
    </RemyProvider>
  )
}

const PreviewApp = bridge ? null : lazy(() => import("./preview-app"))

const draw = () => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme={isNative() ? "system" : "light"} enableSystem disableTransitionOnChange>
      <TooltipProvider delayDuration={500}>
        {PreviewApp ? <Suspense><PreviewApp /></Suspense> : <NativeApp bridge={bridge!} client={client!} />}
        <Toaster position="bottom-center" closeButton={false} expand />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>
)
if (client) {
  // For as long as the page lives, and before the app's code is here: the brain's answers come while it loads.
  codeClient.bindHome(client)
  client.start()
  afterHome(() => import("@/bridge/saved-people").then((m) => m.expirePeople()))
  void loadChosen().then(draw, draw)
} else draw()
