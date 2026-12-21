import DOMPurify from "dompurify"

/**
 * Mail from strangers, made safe to show. It's cleaned here, then shown in a frame that can't run scripts and whose own
 * policy refuses every request, so one mistake in any layer still leaves the other two.
 */
export interface CleanMail {
  css: string
  /** The body tag's own attributes, then what's inside it. */
  attributes: string
  html: string
  /** Someone typed it rather than designed it, so it takes Remy's own colours. */
  plain: boolean
  /** Pictures that would tell the sender he opened it. */
  blocked: number
  quoted: boolean
  cids: string[]
}

const ATTRIBUTES = new Set(["align", "valign", "width", "height", "bgcolor", "color", "text", "cellpadding", "cellspacing", "border", "colspan", "rowspan", "dir", "lang", "alt", "style", "class", "id", "href", "src", "start", "type", "face", "size", "hspace", "vspace", "nowrap", "reversed", "value"])
const TAGS = new Set("a abbr address article aside b big blockquote body br caption center cite code col colgroup dd del dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q s samp section small span strike strong sub sup table tbody td tfoot th thead time tr tt u ul var wbr".toUpperCase().split(" "))
const FORBIDDEN = ["form", "input", "button", "textarea", "select", "option", "optgroup", "fieldset", "legend", "label", "datalist", "output", "progress", "meter", "dialog", "details", "summary", "link", "meta", "base", "template", "slot", "svg", "math", "iframe", "object", "embed", "video", "audio", "source", "track", "picture", "map", "area", "canvas", "marquee", "noscript"]

const FETCHES = /url\s*\(|image-set|image\s*\(|cross-fade|element\s*\(|paint\s*\(|src\s*\(|expression|javascript:|attr\s*\(/i
const VIEWPORT = /\d(?:[sld]?v(?:h|b|min|max))\b/i

type Declaration = [name: string, value: string]

function pieces(css: string, ends: string): { at: number; end: string } {
  let quote = "", depth = 0
  for (let i = 0; i < css.length; i++) {
    const c = css[i]
    if (quote) { if (c === quote) quote = "" }
    else if (c === '"' || c === "'") quote = c
    else if (c === "(") depth++
    else if (c === ")") depth = Math.max(0, depth - 1)
    else if (!depth && ends.includes(c)) return { at: i, end: c }
  }
  return { at: css.length, end: "" }
}

function declarations(css: string): Declaration[] {
  const found: Declaration[] = []
  while (css) {
    const { at } = pieces(css, ";")
    const one = css.slice(0, at)
    css = css.slice(at + 1)
    const colon = one.indexOf(":")
    const name = one.slice(0, colon).trim().toLowerCase()
    const value = one.slice(colon + 1).trim().replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)"'\\]*)\s*\)/gi, "none")
    if (colon < 1 || !/^-{0,2}[a-z][\w-]*$/.test(name) || !value || /[\\<>{}@]/.test(value) || FETCHES.test(value)) continue
    if (/^(?:mso-|animation|transition|behavior|-moz-binding|z-index|pointer-events)/.test(name) || (name === "position" && !/^(?:static|relative)\b/i.test(value))) continue
    if (/height|block-size|inset|top|bottom/.test(name) && VIEWPORT.test(value)) continue
    found.push([name, value])
  }
  return found
}

const written = (rules: Declaration[]) => rules.map(([name, value]) => name + ":" + value).join(";")

/** Keeps ordinary rules and width queries. Imports, fonts, dark variants and anything that could fetch are left out. */
function sheet(css: string, each: (rule: Declaration) => Declaration | undefined, depth = 0): string {
  let out = ""
  css = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "").replace(/<!--|-->/g, "")
  while (css.trim()) {
    const { at, end } = pieces(css, "{;}")
    const head = css.slice(0, at).trim()
    css = css.slice(at + 1)
    if (end !== "{") continue
    let level = 1, i = 0
    while (i < css.length && level) {
      const next = pieces(css.slice(i), "{}")
      if (!next.end) { i = css.length; break }
      level += next.end === "{" ? 1 : -1
      i += next.at + 1
    }
    const inner = css.slice(0, level ? i : i - 1)
    css = css.slice(i)
    if (/[\\<]/.test(head)) continue
    if (/^@media\b/i.test(head)) {
      if (depth < 3 && !/prefers-/i.test(head)) out += head + "{" + sheet(inner, each, depth + 1) + "}"
    } else if (head && !head.startsWith("@")) {
      const rules = declarations(inner).flatMap((rule) => { const kept = each(rule); return kept ? [kept] : [] })
      if (rules.length) out += head + "{" + written(rules) + "}\n"
    }
  }
  return out
}

const NAMED: Record<string, [number, number, number]> = { black: [0, 0, 0], white: [255, 255, 255], windowtext: [0, 0, 0], navy: [0, 0, 128], darkblue: [0, 0, 139] }

function channels(color: string): number[] | undefined {
  const text = color.trim().toLowerCase().replace(/\s*!important$/, "")
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1]
  return hex ? (hex.length === 3 ? [...hex].map((c) => parseInt(c + c, 16)) : [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)))
    : NAMED[text] ?? /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(text)?.slice(1).map(Number)
}

function brightness(color: string): number | undefined {
  const parts = channels(color)
  if (!parts) return
  const [r, g, b] = parts.map((part) => { const c = part / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const clear = (value: string) => /^(?:none|transparent|inherit|initial|unset|0(?:\s|$))/i.test(value.trim()) || (brightness(value.split(/\s(?![^(]*\))/)[0]) ?? 0) > 0.93
const paints = ([name, value]: Declaration) => (name === "background" || name === "background-color") && !clear(value)
/** In mail someone typed, ink and paper colours only fight the theme, so they go. A colour chosen to stand out stays, lighter in the dark. */
const themed = (dark: boolean) => ([name, value]: Declaration): Declaration | undefined => {
  if (name === "background" || name === "background-color") return
  if (name !== "color") return [name, value]
  const parts = channels(value)
  if (!parts || Math.max(...parts) - Math.min(...parts) < 40) return
  const light = brightness(value)!
  if (!dark) return light > 0.6 ? undefined : [name, value]
  return [name, light < 0.3 ? `rgb(${parts.map((part) => Math.round(part + (255 - part) * 0.5)).join(",")})` : value]
}

const small = (value: string | null) => value !== null && /^\s*[0-3](?:px)?\s*$/.test(value)

/** Whether a picture is there to report that he opened the message rather than to be seen. */
function tracks(img: Element, rules: Declaration[]) {
  const css = new Map(rules)
  return small(img.getAttribute("width")) || small(img.getAttribute("height")) || small(css.get("width") ?? null) || small(css.get("height") ?? null)
    || css.get("display") === "none" || css.get("visibility") === "hidden" || /^0(?:\.0+)?$/.test(css.get("opacity") ?? "")
}

export function webLink(href: string): string | undefined {
  const text = href.replace(/[\u0000-\u0020\u007f]+/g, "")
  if (!/^(?:https?:\/\/[^/]|mailto:)/i.test(text)) return
  try {
    const url = new URL(text)
    return url.protocol === "mailto:" || url.hostname ? url.href : undefined
  } catch { return }
}

/** An empty picture the size of the one that isn't here yet, so the message keeps its shape. */
function space(img: Element) {
  const size = (name: string) => { const value = Number(img.getAttribute(name)); return value > 0 && value < 4_000 ? value : undefined }
  const width = Math.round(size("width") ?? 240)
  const height = Math.round(size("height") ?? Math.min(80, width / 3))
  const bytes = [width & 255, width >> 8, height & 255, height >> 8]
  return "data:image/gif;base64," + btoa("GIF89a" + String.fromCharCode(...bytes) + "\x80\0\0\0\0\0\xff\xff\xff!\xf9\x04\x01\0\0\0\0,\0\0\0\0\x01\0\x01\0\0\x02\x01D\0;")
}

const QUOTES = '.gmail_quote_container, .gmail_quote, .yahoo_quoted, .protonmail_quote, .moz-cite-prefix, blockquote[type="cite"], #appendonsend, #divRplyFwdMsg'

/** Marks the earlier messages a reply carries below it, unless he'd be left with nothing or something was written after them. */
function fold(body: HTMLElement) {
  const first = body.querySelector(QUOTES)
  if (!first || /^[\s>*_-]*(?:forwarded message|begin forwarded)/i.test(first.textContent ?? "")) return false
  const rest = first.matches("#appendonsend, #divRplyFwdMsg")
  const start = rest && first.previousElementSibling?.tagName === "HR" ? first.previousElementSibling : first
  const after: ChildNode[] = []
  for (let node: Node = start; node !== body; node = node.parentNode!) for (let next = node.nextSibling; next; next = next.nextSibling) after.push(next)
  const quotes = (node: ChildNode) => node.nodeType === 1 && ((node as Element).matches(QUOTES + ", blockquote") || (node as Element).querySelector("blockquote") !== null)
  if (!rest && after.some((node) => node.textContent?.trim() && !quotes(node))) return false
  const range = [...body.querySelectorAll("*")].filter((el) => el.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING && !el.contains(start))
  if (!range.some((el) => el.tagName === "IMG" || el.textContent?.trim()) && !(body.textContent ?? "").split(first.textContent ?? "")[0].trim()) return false
  const before: ChildNode[] = []
  for (let node = start.previousSibling; node && (node.nodeName === "BR" || !node.textContent?.trim()) && !(node as Element).querySelector?.("img"); node = node.previousSibling) if (node.nodeName !== "IMG" && node.nodeName !== "HR") before.push(node)
  for (const node of [...before, start, ...after]) {
    if (node.nodeType === 1) (node as Element).classList.add("remy-quote")
    else if (node.textContent?.trim()) {
      const span = body.ownerDocument.createElement("span")
      span.className = "remy-quote"
      node.replaceWith(span)
      span.append(node)
    }
  }
  return true
}

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

export function cleanMail(source: string, { pictures = false, dark = false }: { pictures?: boolean; dark?: boolean } = {}): CleanMail {
  const root = DOMPurify.sanitize(source, {
    WHOLE_DOCUMENT: true, RETURN_DOM: true, USE_PROFILES: { html: true }, FORBID_TAGS: FORBIDDEN, FORBID_ATTR: ["srcset", "background", "poster", "ping", "action", "formaction"],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  }) as HTMLElement
  const body = root.querySelector("body") ?? root
  const sheets = [...root.querySelectorAll("style")].map((style) => { style.remove(); return style.textContent ?? "" })
  let blocked = 0, painted = false, seen = 0
  const cids = new Set<string>()
  for (const el of [...body.querySelectorAll("*")]) if (!TAGS.has(el.tagName)) el.remove()
  const elements = [body, ...body.querySelectorAll<HTMLElement>("*")]
  for (const el of elements) {
    for (const { name } of [...el.attributes]) if (!ATTRIBUTES.has(name.toLowerCase())) el.removeAttribute(name)
    const rules = declarations(el.getAttribute("style") ?? "")
    if (rules.length) el.setAttribute("style", written(rules))
    else el.removeAttribute("style")
    painted ||= rules.some(paints) || (el.hasAttribute("bgcolor") && !clear(el.getAttribute("bgcolor")!))
    if (el.tagName === "A") {
      const href = webLink(el.getAttribute("href") ?? "")
      if (href?.startsWith("mailto:")) {
        el.removeAttribute("href")
        el.setAttribute("data-mailto", href)
        el.setAttribute("tabindex", "-1")
      } else if (href) {
        el.setAttribute("href", href)
        el.setAttribute("target", "_blank")
        el.setAttribute("rel", "noopener noreferrer")
        const host = pretends(el.textContent ?? "", href)
        if (host) el.setAttribute("title", host)
      } else el.removeAttribute("href")
    } else el.removeAttribute("href")
    if (el.tagName !== "IMG") {
      el.removeAttribute("src")
      continue
    }
    const src = (el.getAttribute("src") ?? "").trim()
    if (tracks(el, rules)) el.remove()
    else if (/^cid:/i.test(src)) {
      let cid = src.slice(4)
      try { cid = decodeURIComponent(cid) } catch { /* sent unescaped */ }
      cids.add(cid)
      el.setAttribute("src", space(el))
      el.setAttribute("data-cid", cid)
      seen++
    } else if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);/i.test(src)) seen++
    else if (/^https?:\/\//i.test(src)) {
      seen++
      if (pictures) el.setAttribute("src", src.replace(/^http:/i, "https:"))
      else {
        blocked++
        el.setAttribute("src", space(el))
        el.setAttribute("data-blocked", "")
      }
    } else el.remove()
  }
  const all = sheets.map((css) => sheet(css, (rule) => {
    painted ||= paints(rule)
    return rule
  })).join("")
  const plain = !painted && body.querySelectorAll("table").length < 3 && blocked + seen - cids.size < 3
  const theme = themed(dark)
  if (plain) for (const el of elements) {
    for (const name of ["bgcolor", "text"]) el.removeAttribute(name)
    const color = el.hasAttribute("color") && theme(["color", el.getAttribute("color")!])
    if (color) el.setAttribute("color", color[1])
    else el.removeAttribute("color")
    const rules = declarations(el.getAttribute("style") ?? "").flatMap((rule) => { const kept = theme(rule); return kept ? [kept] : [] })
    if (rules.length) el.setAttribute("style", written(rules))
    else el.removeAttribute("style")
  }
  const quoted = fold(body)
  return {
    css: (plain ? sheets.map((css) => sheet(css, theme)).join("") : all).replace(/</g, ""),
    attributes: [...body.attributes].map(({ name, value }) => " " + name + '="' + escape(value) + '"').join(""),
    html: body.innerHTML, plain, blocked, quoted, cids: [...cids],
  }
}

const BLOCKS = new Set("P DIV LI TR H1 H2 H3 H4 H5 H6 BLOCKQUOTE PRE TABLE UL OL HR SECTION ARTICLE HEADER FOOTER".split(" "))

/** A message's words alone, for a draft he goes on writing and for when its frame can't be shown. */
export function mailText(html: string): string {
  const read = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent ?? "").replace(/\s+/g, " ")
    if (node.nodeType !== 1) return ""
    const el = node as Element
    if (el.tagName === "BR") return "\n"
    const inner = [...el.childNodes].map(read).join("")
    return BLOCKS.has(el.tagName) ? "\n" + inner.trim() + "\n" : inner
  }
  const body = new DOMParser().parseFromString(cleanMail(html).html, "text/html").body
  return read(body).replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
}

/** What the page a link opens is really called, when its words say it's somewhere else. */
export function pretends(text: string, href: string): string | undefined {
  let host: string
  try {
    const url = new URL(href)
    if (url.protocol === "mailto:") return
    host = url.hostname.replace(/^www\./, "")
  } catch { return }
  const said = /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[/:?#\s]|$)/i.exec(text.trim())?.[1].toLowerCase().replace(/^www\./, "")
  if (!said || host === said || host.endsWith("." + said)) return
  return host
}

const BASE = `
html,body{height:auto!important;min-height:0!important;max-height:none!important}
html{overflow:hidden!important}
body{overflow:visible!important}
body{margin:0;color:#1b1e26;background:#fff;font:14px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;overflow-wrap:anywhere;-webkit-text-size-adjust:none}
#remy-mail{display:flow-root}
img{max-width:100%}
img[data-blocked],img[data-cid]{background:rgb(127 127 140/.12);border-radius:4px}
pre{white-space:pre-wrap}
a[href],a[data-mailto]{cursor:pointer}
a[data-mailto]{color:#2f5bd3;text-decoration:underline;outline:none}
html.dark a[data-mailto]{color:#8fb0ff}
html:not(.quotes) .remy-quote{display:none!important}
html.plain body{background:transparent;color:#1b1e26}
html.plain a{color:#2f5bd3}
html.plain blockquote{margin:0;padding-left:12px;border-left:2px solid rgb(127 127 140/.3)}
html.plain p{margin:0 0 .85em}
html.plain p:last-child{margin-bottom:0}
html.dark{color-scheme:dark}
html.dark body{color:#f5f5f7}
html.dark a{color:#8fb0ff}
`

/** The page the frame shows. Its policy comes first, so nothing after it can fetch or run. */
export function mailPage(mail: CleanMail, { dark = false, pictures = false, quotes = false }: { dark?: boolean; pictures?: boolean; quotes?: boolean } = {}) {
  const look = [mail.plain && "plain", mail.plain && dark && "dark", quotes && "quotes"].filter(Boolean).join(" ")
  return '<!doctype html><html class="' + look + '"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:' + (pictures ? " https:" : "")
    + '; form-action \'none\'; base-uri \'none\'"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off"><style>' + BASE + "</style><style>" + mail.css + "</style></head><body" + mail.attributes
    + '><div id="remy-mail">' + mail.html + "</div></body></html>"
}
