import { useId, useMemo, useState, type CSSProperties } from "react"
import { ArrowUpRight, ChevronDown, Copy, Search } from "lucide-react"
import { toast } from "sonner"
import { DetailCard } from "@/components/detail-card"
import { away, WebLink } from "@/components/prose"
import { Button } from "@/components/ui/button"
import { whenOf } from "@/lib/format"
import type { Shortlist, ShortlistPhoto } from "@/work/model"
import { useMinute } from "./bits"
import { photoFor } from "./shortlist-photos"

const DOORDASH = "https://www.doordash.com/"
const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => toast("Copied"), () => toast.error("Couldn’t copy that"))

function Photo({ photo, name, onError }: { photo: NonNullable<ReturnType<typeof photoFor>>; name: string; onError: () => void }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const { src, credit } = photo
  return (
    <>
      <button className="shortlist-photo cursor-zoom-in overflow-hidden rounded-xl bg-zinc-100 p-3" data-morph={id} aria-label={"Enlarge " + name} onClick={() => setOpen(true)}>
        <img className="size-full object-contain mix-blend-multiply" src={src} alt={name} onError={onError} />
      </button>
      <DetailCard open={open} onOpenChange={setOpen} container={null} layoutId={id} title={name}>
        <img className="max-h-[66vh] w-full rounded-xl bg-white object-contain p-3" src={src} alt={name} onError={onError} />
        <p className="mt-2 text-small text-muted-foreground wrap-anywhere">Photo: {credit}</p>
      </DetailCard>
    </>
  )
}

/** Things to buy or eat, side by side, and the way into the shop's own site, where he finishes. What no page said shows as not found. */
export function ShortlistCard({ title, list, photos: supplied }: { title: string; list: Shortlist; photos?: ShortlistPhoto[] }) {
  const { service, store, place, currency, options, checked_at } = list
  const now = useMinute()
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency })
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState<string[]>([])
  const matched = useMemo(() => options.map((option) => photoFor(option, supplied)), [options, supplied])
  const photos = matched.map((photo) => photo && !failed.includes(photo.src) ? photo : undefined)
  const allPictured = photos.every(Boolean)
  const mixed = photos.some(Boolean) && !allPictured
  const rows = options[0]?.facts.length ?? 0
  const where = place ?? store?.replace(/^./, (c) => c.toUpperCase())
  return (
    <article aria-label={title} className="shortlist ml-8 rounded-card border bg-card text-body">
      <header className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2.5">
        <p className="font-medium wrap-anywhere">{title}</p>
        {where && <span className="text-small text-muted-foreground">{where}</span>}
        <span className="ml-auto shrink-0 text-small text-faint tabular">{whenOf(checked_at, now)}</span>
      </header>
      <ul className="shortlist-grid" data-mixed={mixed || undefined} style={{ "--options": options.length, "--rows": (expanded ? rows : 0) + (allPictured ? 4 : 3) } as CSSProperties}>
        {options.map(({ name, from, page, price, facts, link }, index) => {
          const photo = photos[index]
          return (
            <li key={JSON.stringify([page.url, name, from])} className="shortlist-option">
              {photo && <Photo photo={photo} name={name} onError={() => setFailed((old) => [...old, photo.src])} />}
              <div className="shortlist-name min-w-0">
                <p className="text-[15px] font-semibold text-pretty wrap-anywhere"><WebLink url={page.url}>{name}</WebLink></p>
                {from && <p className="text-small text-muted-foreground wrap-anywhere">{from}</p>}
              </div>
              <p className="min-w-0">
                {price ? <><span className="mr-1.5 text-[15px] font-semibold tabular">{money.format(price.amount)}</span><span className="text-small text-muted-foreground wrap-anywhere"><WebLink url={price.url}>{price.site}</WebLink></span></>
                  : <><span className="mr-1.5 text-muted-foreground">Price not found</span><span className="text-small text-muted-foreground wrap-anywhere">{page.site}</span></>}
              </p>
              <dl className={expanded ? "contents" : "hidden"}>
                {facts.map(({ label, text, url }) => (
                  <div key={label} className="shortlist-fact">
                    <dt className="min-w-0 text-small text-muted-foreground wrap-anywhere">{label}</dt>
                    <dd className={text ? "min-w-0 text-pretty wrap-anywhere" : "text-muted-foreground"}>{!text ? "Not found" : url && url !== page.url && url !== price?.url ? <WebLink url={url}>{text}</WebLink> : text}</dd>
                  </div>
                ))}
              </dl>
              <div className="pt-1">
                {link ? <Button asChild size="sm" variant="pill" className="rounded-full px-3"><a {...away(link.url)} aria-label={(link.kind === "product" ? "Open on Amazon: " : "Search Amazon: ") + name}>{link.kind === "product" ? <ArrowUpRight /> : <Search />}{link.kind === "product" ? "Open on Amazon" : "Search Amazon"}</a></Button>
                  : <Button size="sm" variant="pill" aria-label={"Copy order: " + name} className="rounded-full px-3" onClick={() => copy(from ? `${name}\n${from}` : name)}><Copy /> Copy order</Button>}
              </div>
            </li>
          )
        })}
      </ul>
      {(rows > 0 || service === "doordash") && <footer className="flex flex-wrap items-center justify-between border-t px-3 py-1.5">
        {rows > 0 && <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>Details <ChevronDown className={expanded ? "rotate-180" : ""} /></Button>}
        {service === "doordash" && <Button asChild size="sm" variant="ghost" className="ml-auto rounded-full px-3"><a {...away(DOORDASH)}>Open DoorDash <ArrowUpRight /></a></Button>}
      </footer>}
    </article>
  )
}
