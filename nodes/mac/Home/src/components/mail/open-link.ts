import type { MailDesk } from "@/bridge/mail"
import { isNative } from "@/bridge/native"
import { openCompose } from "@/lib/mail"
import { webLink } from "@/lib/mail-html"

export const openInGmail = (thread: string, address = "") => openLink(`https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#all/${encodeURIComponent(thread)}`)

/** Opens a page or a file in his browser. On the Mac the page never leaves: the window passes the address on. */
export function openLink(url: string) {
  const href = webLink(url)
  if (!href) return
  const link = document.createElement("a")
  link.href = href
  link.rel = "noopener noreferrer"
  if (!isNative()) link.target = "_blank"
  link.click()
}

/** Gmail's link for a file opens in his browser. A small file comes as its bytes instead, and he says where to put it. */
export async function openFile(desk: MailDesk, { name, url }: { name: string; url: string }) {
  if (!url.startsWith("data:")) return openLink(url)
  if (isNative()) return desk.keep(name, url.slice(url.indexOf(",") + 1))
  const link = document.createElement("a")
  link.href = url
  link.download = name
  link.click()
}

/** An address in a message opens a new message to it. */
export function openMailto(href: string) {
  const url = new URL(href)
  const people = [decodeURIComponent(url.pathname), url.searchParams.get("to") ?? ""].join(",").split(",").map((one) => one.trim()).filter(Boolean)
  openCompose({ to: people, subject: url.searchParams.get("subject") ?? undefined, text: url.searchParams.get("body") ?? undefined })
}
