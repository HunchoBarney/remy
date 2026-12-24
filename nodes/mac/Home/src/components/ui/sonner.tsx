import { useEffect, useRef } from "react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"
import { useNoticePlace } from "@/lib/notice-place"

/**
 * Sonner holds every notice while the pointer is on one or pressing one, and waits to be told it left.
 * It may not hear when that notice has just gone, or when the press ended elsewhere, so this tells it.
 * Only Sonner hears it: a hover card, which listens on the document, would otherwise stay open.
 */
function useLetGo() {
  const notices = useRef<HTMLElement>(null)
  useEffect(() => {
    const within = (event: Event) => notices.current!.contains(event.target as Node)
    const letGo = () => {
      const list = notices.current?.querySelector("ol")
      if (!list) return
      for (const type of ["pointerup", "dragend"]) {
        document.body.addEventListener(type, (event) => event.stopPropagation(), { once: true })
        list.dispatchEvent(new Event(type, { bubbles: true }))
      }
    }
    const up = (event: Event) => { if (!within(event)) letGo() }
    const over = (event: MouseEvent) => { if (!event.buttons && !within(event)) letGo() }
    const list = new MutationObserver(letGo)
    list.observe(notices.current!, { childList: true })
    document.addEventListener("pointerup", up, true)
    document.addEventListener("mouseover", over)
    return () => {
      list.disconnect()
      document.removeEventListener("pointerup", up, true)
      document.removeEventListener("mouseover", over)
    }
  }, [])
  return notices
}

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()
  const notices = useLetGo()
  const folded = useNoticePlace(notices)

  return (
    <Sonner
      ref={notices}
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
      expand={props.expand && !folded}
    />
  )
}

export { Toaster }
