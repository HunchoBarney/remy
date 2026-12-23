import type { RemyClient } from "@/bridge/client"
import type { ContactLink } from "@/bridge/types"
import { hasMail } from "./contact-mail"
import { openCompose } from "./mail"
import { EMAIL_PATTERN } from "./email"

/** The number as the Mac dials it, without its extension. Letters and star or hash codes, which can change a phone's settings, give none. */
export function dialable(value: string) {
  const main = value.split(/\s*(?:;|,|x|ext)/i)[0].trim()
  if (!/^\+?[\d\s().\u2010-\u2013-]+$/.test(main)) return undefined
  const number = main.replace(/[^+\d]/g, "")
  return /^\+?\d{3,15}$/.test(number) ? number : undefined
}

/** Whether Remy and the Mac can write to it. */
export const emailable = (address: string) => EMAIL_PATTERN.test(address.trim())

function open(client: RemyClient, how: ContactLink, to?: string) {
  if (navigator.userActivation && !navigator.userActivation.isActive) return
  client.send({ type: "contacts.open", how, ...(to && { to }) }, "open")
}

/** Every call from Remy starts here: today the Mac's own calling, on his press only. */
export function callPerson(client: RemyClient, number: string, how: "call" | "facetime" | "facetime-audio" = "call") {
  const to = dialable(number)
  if (to) open(client, how, to)
}

export function messagePerson(client: RemyClient, handle: string) {
  const to = handle.includes("@") ? emailable(handle) && handle.trim() : dialable(handle)
  if (to) open(client, "message", to)
}

export function emailPerson(client: RemyClient, address: string) {
  const to = address.trim()
  if (!emailable(to)) return
  if (hasMail(client.state)) openCompose({ to: [to] })
  else client.send({ type: "open", target: `mailto:${encodeURIComponent(to)}` }, "open")
}

/** Opens someone's own card in the Mac's Contacts app, ready to edit. */
export const openCard = (client: RemyClient, card: string) => open(client, "card", card)

export const openContactsSettings = (client: RemyClient) => open(client, "settings")
