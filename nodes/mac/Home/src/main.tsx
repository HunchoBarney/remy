import { lazy, StrictMode, Suspense, useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { ThemeProvider } from "next-themes"
import { MotionConfig } from "motion/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/sonner"
import { RemyClient } from "@/bridge/client"
import { codeClient } from "@/bridge/code"
import { isNative, nativeBridge } from "@/bridge/native"
import { RemyProvider } from "@/state"
import { ChosenShell } from "@/next/chosen"
import { useClientFor } from "@/lib/use-client-for"
import "./index.css"

function NativeApp() {
  const [bridge] = useState(nativeBridge)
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

const PreviewApp = isNative() ? null : lazy(() => import("./preview-app"))

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme={isNative() ? "system" : "light"} enableSystem disableTransitionOnChange>
      <TooltipProvider delayDuration={500}>
        {PreviewApp ? <Suspense><PreviewApp /></Suspense> : <NativeApp />}
        <Toaster position="bottom-center" closeButton={false} />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>
)
