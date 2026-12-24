import { useEffect } from "react"
import { FRAME_KEY, homeKey } from "@/bridge/snapshot"

/** The window's bar, areas and band as they are now, with nothing that counts, names or reports anything. */
export function frameOf(shell: HTMLElement) {
  const frame = shell.cloneNode(false) as HTMLElement
  frame.dataset.boot = ""
  frame.inert = true
  frame.ariaHidden = "true"
  const band = shell.querySelector(":scope > .home-dither")?.cloneNode(true) as HTMLElement | undefined
  band?.removeAttribute("data-live")
  band?.querySelectorAll(".home-dither-band > :not(.home-dither-still)").forEach((el) => el.remove())
  const bar = shell.querySelector(":scope > header")!.cloneNode(true) as HTMLElement
  bar.querySelectorAll("[data-passing], [data-title] > *").forEach((el) => el.remove())
  const row = document.createElement("div")
  row.className = "flex min-h-0 flex-1"
  const areas = shell.querySelector("nav[aria-label=Areas]")!.cloneNode(true) as HTMLElement
  areas.querySelectorAll("[data-passing]").forEach((el) => el.remove())
  areas.querySelectorAll("[aria-description]").forEach((el) => el.removeAttribute("aria-description"))
  row.append(areas)
  frame.append(...(band ? [band] : []), bar, row)
  return frame.outerHTML
}

/** Keeps the frame while Home is open, for this home and this build only: index.html shows it until the app draws. */
export function useKeptFrame(shell: HTMLElement | null, home: boolean, ...looks: unknown[]) {
  const look = JSON.stringify(looks)
  useEffect(() => {
    if (!shell || !home) return
    const timer = setTimeout(() => {
      const key = homeKey(), app = document.querySelector<HTMLScriptElement>("script[type=module][src]")?.src
      if (!key || !app) return
      try { localStorage.setItem(FRAME_KEY, JSON.stringify({ key, app, html: frameOf(shell) })) } catch { /* Next time opens on the background alone. */ }
    }, 1000)
    return () => clearTimeout(timer)
  }, [shell, home, look])
}
