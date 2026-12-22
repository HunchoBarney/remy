import type { CSSProperties } from "react"
import { ArrowUpRight, Copy, Search } from "lucide-react"
import { toast } from "sonner"
import { away, WebLink } from "@/components/prose"
import { Button } from "@/components/ui/button"
import { whenOf } from "@/lib/format"
import type { Shortlist } from "@/work/model"
import { useMinute } from "./bits"

const DOORDASH = "https://www.doordash.com/"
const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => toast("Copied"), () => toast.error("Couldn’t copy that"))

/** Things to buy or eat, side by side, and the way into the shop's own site, where he finishes. What no page said shows as not found. */
export function ShortlistCard({ title, list }: { title: string; list: Shortlist }) {
  const { service, store, place, currency, options, checked_at } = list
  const now = useMinute()
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency })
  const labels = options[0]?.facts.map(({ label }) => label) ?? []
  const where = place ?? store?.replace(/^./, (c) => c.toUpperCase())
  return (
    <article aria-label={title} className="shortlist ml-8 rounded-card border bg-card text-body">
      <header className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2.5">
        <p className="font-medium wrap-anywhere">{title}</p>
        {where && <span className="text-small text-muted-foreground">{where}</span>}
        <span className="ml-auto shrink-0 text-small text-faint tabular">{whenOf(checked_at, now)}</span>
      </header>
      <div className="shortlist-grid" style={{ "--options": options.length, "--rows": labels.length + 3 } as CSSProperties}>
        <div aria-hidden className="shortlist-labels text-small text-muted-foreground">{labels.map((label, i) => <span key={label} className="min-w-0 wrap-anywhere" style={{ gridRow: i + 3 }}>{label}</span>)}</div>
        <ul className="contents">
          {options.map(({ name, from, page, price, facts, link }) => (
            <li key={name + (from ?? "")} className="shortlist-option">
              <div className="min-w-0">
                <p className="font-medium text-pretty wrap-anywhere"><WebLink url={page.url}>{name}</WebLink></p>
                {from && <p className="text-small text-muted-foreground wrap-anywhere">{from}</p>}
              </div>
              <p className="min-w-0">
                {price ? <><span className="mr-1.5 text-[15px] font-semibold tabular">{money.format(price.amount)}</span><span className="text-small text-muted-foreground wrap-anywhere"><WebLink url={price.url}>{price.site}</WebLink></span></>
                  : <span className="text-muted-foreground">Price not found</span>}
              </p>
              <dl className="contents">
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
          ))}
        </ul>
      </div>
      {service === "doordash" && <footer className="flex justify-end border-t px-3 py-1.5"><Button asChild size="sm" variant="ghost" className="rounded-full px-3"><a {...away(DOORDASH)}>Open DoorDash <ArrowUpRight /></a></Button></footer>}
    </article>
  )
}
