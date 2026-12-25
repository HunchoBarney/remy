import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTheme } from "next-themes"
import { Ellipsis, Image } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { MailMessage } from "@/lib/mail"
import { type CleanMail, cleanMail, mailPage, mailText } from "@/lib/mail-html"
import { splitQuote } from "@/lib/mail-text"
import { cn } from "@/lib/utils"
import { openMailto } from "./open-link"
import { useDesk, useMail } from "./use-mail"

const cleaned = new WeakMap<MailMessage, Map<string, CleanMail>>()
/** Cleaning a long newsletter takes a moment, so each message is cleaned once for each way it's shown. */
export function clean(message: MailMessage, pictures: boolean, dark: boolean) {
  const kept = cleaned.get(message) ?? new Map<string, CleanMail>()
  cleaned.set(message, kept)
  const key = `${pictures}${dark}`
  const made = kept.get(key) ?? cleanMail(message.html ?? "", { pictures, dark })
  kept.set(key, made)
  return made
}

/** How tall each message was when it was last measured, so opening it again doesn't jump. */
const heights = new Map<string, number>()

function Quote({ open, onClick }: { open: boolean; onClick: () => void }) {
  return <button type="button" aria-expanded={open} aria-label={open ? "Hide earlier messages" : "Show earlier messages"} title={open ? "Hide earlier messages" : "Show earlier messages"} onClick={onClick} className="mt-2 grid h-4 w-7 place-items-center rounded-full bg-foreground/[0.07] text-muted-foreground outline-none hover:bg-foreground/[0.12] focus-visible:ring-2 focus-visible:ring-ring/60"><Ellipsis className="size-3.5" /></button>
}

const LINK = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]}'’”]|[^\s@<>()",;:]+@(?:[a-z0-9-]+\.)+[a-z]{2,})/gi

function Words({ text }: { text: string }) {
  return text.split(LINK).map((part, i) => i % 2 === 0 ? <Fragment key={i}>{part}</Fragment>
    : /^https?:/i.test(part) ? <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="text-[#2f5bd3] underline underline-offset-2 dark:text-[#8fb0ff]">{part}</a>
    : <button key={i} type="button" className="text-[#2f5bd3] underline underline-offset-2 dark:text-[#8fb0ff]" onClick={() => openMailto("mailto:" + part)}>{part}</button>)
}

function PlainBody({ text }: { text: string }) {
  const { words, quote } = useMemo(() => splitQuote(text), [text])
  const [open, setOpen] = useState(false)
  return (
    <div dir="auto" className="text-lead leading-[1.5] tracking-normal whitespace-pre-wrap wrap-anywhere select-text">
      <Words text={words} />
      {quote && <div><Quote open={open} onClick={() => setOpen(!open)} />{open && <div className="mt-2 text-muted-foreground"><Words text={quote} /></div>}</div>}
    </div>
  )
}

/**
 * The cleaned message in a frame of its own that can't run anything. It's measured from here, never from inside, because
 * WebKit runs no listeners in a frame that isn't allowed scripts.
 */
function Frame({ message, account, mail, dark, pictures, onBlank }: { message: MailMessage; account: string; mail: CleanMail; dark: boolean; pictures: boolean; onBlank: () => void }) {
  const desk = useDesk()
  const frame = useRef<HTMLIFrameElement>(null)
  const [quotes, setQuotes] = useState(false)
  const [shown, setShown] = useState(false)
  const [height, setHeight] = useState(heights.get(message.id) ?? 120)
  const page = useMemo(() => mailPage(mail, { dark, pictures }), [mail, dark, pictures])

  useLayoutEffect(() => {
    const el = frame.current
    if (!el) return
    let live = true, timer: ReturnType<typeof setTimeout>, width = 0
    const doc = () => { const inside = el.contentDocument; return inside?.getElementById("remy-mail") && inside.readyState !== "loading" ? inside : undefined }
    const measure = () => {
      const inside = doc()
      if (!inside || !el.clientWidth) return
      width = el.clientWidth
      inside.body.style.setProperty("zoom", "1")
      const wide = inside.documentElement.scrollWidth
      if (wide > width + 1) inside.body.style.setProperty("zoom", String(Math.max(0.4, width / wide)))
      const tall = Math.max(24, Math.ceil(inside.documentElement.getBoundingClientRect().height))
      heights.set(message.id, tall)
      setHeight(tall)
      setShown(true)
    }
    const fill = (inside: Document) => {
      for (const cid of mail.cids) {
        const file = message.inline?.[cid]
        if (file) void desk.file(account, message.id, file, true).then(({ url }) => {
          if (!live || !url.startsWith("data:image/")) return
          for (const image of inside.querySelectorAll<HTMLImageElement>("img[data-cid]")) if (image.dataset.cid === cid) { image.src = url; image.style.background = "none" }
          settle(8)
        }, () => {})
      }
    }
    /** Pictures give a message its height as they land, so it's measured until they have. */
    const settle = (left: number) => {
      clearTimeout(timer)
      measure()
      const waiting = [...doc()?.images ?? []].some((image) => image.src && !image.complete)
      if (live && (left > 0 || waiting)) timer = setTimeout(() => settle(left - 1), waiting ? 160 : 60)
    }
    const began = performance.now()
    const wait = () => {
      if (!live) return
      const inside = doc()
      if (inside) { fill(inside); settle(3) }
      else if (performance.now() - began > 2_000) onBlank()
      else timer = setTimeout(wait, performance.now() - began < 200 ? 4 : 50)
    }
    wait()
    const size = new ResizeObserver(() => { if (width && el.clientWidth !== width) measure() })
    size.observe(el)
    return () => { live = false; clearTimeout(timer); size.disconnect() }
  }, [page, message, account, mail, desk, onBlank])

  useEffect(() => {
    const inside = frame.current?.contentDocument
    if (!shown || !inside) return
    inside.documentElement.classList.toggle("quotes", quotes)
    const tall = Math.max(24, Math.ceil(inside.documentElement.getBoundingClientRect().height))
    heights.set(message.id, tall)
    setHeight(tall)
  }, [quotes, shown, message.id])

  /** A click in the frame takes the keys with it. They come back to Mail unless he's selecting words, and an address he clicked opens a message. */
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = () => { clearInterval(timer); timer = undefined }
    const look = () => {
      const el = frame.current
      if (!el || document.activeElement !== el) return stop()
      const inside = el.contentDocument
      const link = inside?.activeElement as HTMLElement | null
      if (link?.dataset?.mailto) {
        openMailto(link.dataset.mailto)
        link.blur()
      }
      if (inside?.getSelection()?.isCollapsed !== false) el.closest<HTMLElement>("[data-mail-scroll]")?.focus({ preventScroll: true })
    }
    const left = () => setTimeout(() => {
      if (document.activeElement !== frame.current || timer) return
      timer = setInterval(look, 350)
      setTimeout(look, 120)
    })
    window.addEventListener("blur", left)
    return () => { stop(); window.removeEventListener("blur", left) }
  }, [])

  const paper = !mail.plain
  return (
    <>
      <div className={cn("overflow-hidden", paper && "rounded-xl bg-white", paper && dark && "opacity-95")}>
        <iframe ref={frame} title="Message" sandbox="allow-same-origin allow-popups" referrerPolicy="no-referrer" srcDoc={page} tabIndex={-1} scrolling="no"
          className={cn("block w-full border-0", !shown && "opacity-0")} style={{ height, colorScheme: dark && !paper ? "dark" : "light" }} />
      </div>
      {mail.quoted && <Quote open={quotes} onClick={() => setQuotes(!quotes)} />}
    </>
  )
}

export function MessageBody({ message, account }: { message: MailMessage; account: string }) {
  const desk = useDesk()
  const dark = useTheme().resolvedTheme === "dark"
  const sender = message.from.email.toLowerCase()
  const auto = useMail((state) => state.open?.auto === true)
  const [pictures, setPictures] = useState(() => desk.pictures.has(sender) && !auto)
  // Drawing the message again under a press in it would lose that press.
  useEffect(() => { if (!auto && desk.pictures.has(sender) && document.activeElement?.tagName !== "IFRAME") setPictures(true) }, [desk, sender, auto])
  const [blank, setBlank] = useState(false)
  const html = message.html?.trim() ? message.html : undefined
  const mail = html === undefined || blank ? undefined : clean(message, pictures, dark)
  const [onBlank] = useState(() => () => setBlank(true))
  if (!mail) return <PlainBody text={message.text ?? (html ? mailText(html) : "")} />
  return (
    <>
      {mail.blocked > 0 && !pictures && <Button size="xs" variant="ghost" className="mb-2 -ml-2 rounded-full text-muted-foreground" onClick={() => { desk.pictures.add(sender); setPictures(true) }}><Image /> Show images</Button>}
      <Frame message={message} account={account} mail={mail} dark={dark} pictures={pictures} onBlank={onBlank} />
    </>
  )
}
