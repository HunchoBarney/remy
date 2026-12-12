import { useRef, useState } from "react"
import { ArrowRight, Check, Copy } from "lucide-react"
import { Button } from "./ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog"

const dashboard = "https://developer-dashboard.whoop.com/apps/create"
const scopes = "read:sleep read:recovery"
const path = "/oauth/whoop/callback"
const checklist = `WHOOP personal app · planning guide only
1. Confirm permission for this use first. Owning an app does not override WHOOP's terms, including §4.2.
https://developer.whoop.com/api-terms-of-use/#4-whoop-data
2. With a WHOOP membership, create your own team and app in the Developer Dashboard. Use accurate contact and privacy information.
${dashboard}
3. Select only ${scopes}. Leave webhooks off.
4. Register your own HTTPS origin followed by ${path}. Use that exact URL for both authorization and code exchange.
5. Keep the Client ID, Client Secret and rotating tokens in your server's secret store, never in Remy, a browser field or chat.
6. Once supported, pair this Mac with your server. Sign in at WHOOP and approve only your app. Request offline for renewal, not more data.
7. Choose View latest for a private read. Disconnect to revoke. Retry if unconfirmed, or remove access at WHOOP.
https://developer.whoop.com/docs/developing/oauth/`

function CopyValue({ text, label, prefix }: { text: string; label: string; prefix?: string }) {
  const [result, setResult] = useState<"copied" | "manual">()
  const value = useRef<HTMLPreElement>(null)
  const copy = async () => {
    try {
      if (window.top !== window) throw new Error("Embedded preview")
      await navigator.clipboard.writeText(text)
      setResult("copied")
    } catch {
      setResult("manual")
      requestAnimationFrame(() => {
        if (!value.current) return
        const range = document.createRange()
        range.selectNodeContents(value.current)
        value.current.focus()
        window.getSelection()?.removeAllRanges()
        window.getSelection()?.addRange(range)
      })
    }
  }
  return (
    <div>
      <div className={prefix !== undefined ? "mt-2 flex min-w-0 items-center justify-between gap-1 rounded-lg border bg-muted/50 pr-0.5 pl-3" : ""}>
        {prefix !== undefined && <code className="min-w-0 py-2 text-[12px] leading-[17px] select-text"><span className="text-muted-foreground">{prefix}</span><wbr /><span className="inline-block">{text}</span></code>}
        <Button size={prefix !== undefined ? "icon-sm" : "sm"} variant="ghost" title={label} className="rounded-lg text-[12px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]" onClick={copy}>
          {result === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
          <span role="status" className={prefix !== undefined ? "sr-only" : undefined}>{result === "copied" ? "Copied" : label}</span>
        </Button>
      </div>
      {result === "manual" && (
        <div className="mt-1 text-small">
          <p role="status">Copy the selected text manually.</p>
          <pre tabIndex={0} ref={value} className="mt-1 max-h-28 overflow-y-auto rounded-lg bg-muted p-2 break-words whitespace-pre-wrap select-text">{text}</pre>
        </div>
      )}
    </div>
  )
}

export function WhoopSetup({ host, close, next }: { host: string; close: () => void; next?: () => void }) {
  const [server, setServer] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  const turn = () => {
    setServer(!server)
    requestAnimationFrame(() => title.current?.focus())
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent onOpenAutoFocus={e => {
        e.preventDefault()
        if (window.top === window || navigator.userActivation?.hasBeenActive) title.current?.focus()
      }}
        className="max-h-[92dvh] gap-5 overflow-y-auto rounded-2xl p-6 text-[13px] motion-reduce:animate-none sm:max-w-[490px] [&_h3]:text-[13px] [&_h3]:font-semibold [&_p]:leading-[19px]">
        <DialogHeader>
          <p className="mb-1 text-small font-medium text-muted-foreground">Setup preview · {server ? "2" : "1"} of 2</p>
          <DialogTitle ref={title} tabIndex={-1} className="text-[21px] leading-[26px] font-semibold tracking-[-0.02em] outline-none">
            {server ? "Your private server" : "Use your own WHOOP app"}
          </DialogTitle>
          <DialogDescription className="text-[13px] text-foreground">
            {server ? `In this example, ${host} handles sign-in for one member. No live service is connected.`
              : "WHOOP uses OAuth, not a personal API key. You’ll need a membership and an HTTPS server you control."}
          </DialogDescription>
        </DialogHeader>
        {server ? (
          <div className="space-y-4 leading-5">
            <div>
              <h3>Keep credentials on the server</h3>
              <p className="mt-1 text-muted-foreground">Save the Client ID and Client Secret in your server’s secret store. Never paste them into Remy or chat.</p>
            </div>
            <div>
              <h3>Link your account</h3>
              <p className="mt-1 text-muted-foreground">Your server would verify this Mac and handle the callback. Sign in only at WHOOP. The <code>offline</code> scope lets your server renew access on request.</p>
            </div>
            <div>
              <h3>Read on demand</h3>
              <p className="mt-1 text-muted-foreground">View latest shows one sleep and its Recovery. Disconnect stops reads and requests revocation. If unconfirmed, retry or remove access in WHOOP.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-4 leading-5">
            <div>
              <h3>Before registering</h3>
              <p className="mt-1 text-muted-foreground">This is an offline preview. WHOOP’s terms (§4.2) cover AI apps. Permission for Remy is still unconfirmed.</p>
            </div>
            <div>
              <h3>Developer Dashboard</h3>
              <p className="mt-1 text-muted-foreground">If authorized, register your own app with accurate support and privacy details. Select only Sleep and Recovery. Leave webhooks off.</p>
              <CopyValue label="Copy read scopes" text={scopes} prefix="" />
            </div>
            <div>
              <h3>Redirect URI</h3>
              <p className="mt-1 text-muted-foreground">Add this path to your server’s HTTPS address. Replace the example domain and use the exact URL, with no trailing slash.</p>
              <CopyValue label="Copy callback path" text={path} prefix={`https://${host}`} />
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          {server ? <Button size="sm" variant="ghost" onClick={turn}>Back</Button> : <CopyValue label="Copy setup guide" text={checklist} />}
          <Button size="sm" className="rounded-full px-4 text-[12px] pointer-coarse:min-h-[44px]" onClick={server ? next ?? close : turn}>
            {server ? next ? "Simulate sign-in" : "Done" : "Your server"} {(!server || next) && <ArrowRight aria-hidden />}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
