import { lazy, StrictMode, Suspense, useLayoutEffect } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import { MotionConfig } from "motion/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { RemyClient } from "@/bridge/client"
import { codeClient } from "@/bridge/code"
import { isNative, nativeBridge } from "@/bridge/native"
import type { Bridge } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { ChosenShell, loadChosen } from "@/next/chosen"
import { useClientFor } from "@/lib/use-client-for"
import "./index.css"

/** Made once, outside React: the Mac's messages reach only the last one made. */
const bridge = isNative() ? nativeBridge() : null

function NativeApp({ bridge }: { bridge: Bridge }) {
  const client = useClientFor(() => new RemyClient(bridge), [])
  useLayoutEffect(() => codeClient.bindHome(client), [client])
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
        {PreviewApp ? <Suspense><PreviewApp /></Suspense> : <NativeApp bridge={bridge!} />}
        <Toaster position="bottom-center" closeButton={false} />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>
)
if (bridge) void loadChosen().then(draw, draw)
else draw()
