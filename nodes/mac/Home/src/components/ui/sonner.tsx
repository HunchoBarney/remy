import { useEffect, useRef } from "react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

/**
 * Sonner holds every notice while the pointer is on one or pressing one, and waits to be told it left.
 * It is never told when the notice under the pointer has just gone, so this tells it.
 */
function useLetGo() {
  const notices = useRef<HTMLElement>(null)
  useEffect(() => {
    const within = (event: Event) => notices.current!.contains(event.target as Node)
    const letGo = () => { for (const type of ["pointerup", "dragend"]) notices.current?.querySelector("ol")?.dispatchEvent(new Event(type, { bubbles: true })) }
    let pressed = false
    const down = (event: Event) => { pressed = within(event) }
    const up = (event: Event) => { if (pressed && !within(event)) letGo() }
    const over = (event: MouseEvent) => { if (!event.buttons && !within(event)) letGo() }
    const list = new MutationObserver(() => { if (pressed) letGo() })
    list.observe(notices.current!, { childList: true })
    document.addEventListener("pointerdown", down, true)
    document.addEventListener("pointerup", up, true)
    document.addEventListener("mouseover", over)
    return () => {
      list.disconnect()
      document.removeEventListener("pointerdown", down, true)
      document.removeEventListener("pointerup", up, true)
      document.removeEventListener("mouseover", over)
    }
  }, [])
  return notices
}

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()
  const notices = useLetGo()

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
    />
  )
}

export { Toaster }
