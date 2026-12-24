/** One of each thing that opens over the page, made from the shared components, for overlays.mjs to open and close. */
import { StrictMode, useEffect, useRef, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { DetailCard } from "@/components/detail-card"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { FIELD_POPOVER_ATTRIBUTE, useFieldPopover } from "@/hooks/use-field-popover"
import "@/index.css"

const kinds = ["menu", "picker", "dialog", "sheet", "confirm", "card"] as const
type Kind = (typeof kinds)[number]

interface Shown { open?: boolean; onOpenChange?: (open: boolean) => void }
/** `id` names its button, its content and what is in it. Without `button` only `open` opens it. */
function Overlay({ kind, id, button = true, children, onPick, ...shown }: Shown & { kind: Kind; id: string; button?: boolean; children?: ReactNode; onPick?: () => void }) {
  const [card, setCard] = useState(false)
  const opener = <Button id={id} data-morph={"row-" + id}>{id}</Button>
  const inside = <><input aria-label={"In " + id} /><Button id={id + "-pick"} onClick={onPick}>Pick</Button>{children}</>
  const named = { "data-overlay": id, "aria-describedby": undefined }
  if (kind === "menu") return (
    <DropdownMenu {...shown}>
      <DropdownMenuTrigger asChild>{opener}</DropdownMenuTrigger>
      <DropdownMenuContent data-overlay={id}><DropdownMenuItem id={id + "-pick"} onSelect={onPick}>Pick</DropdownMenuItem><DropdownMenuItem>Other</DropdownMenuItem></DropdownMenuContent>
    </DropdownMenu>
  )
  if (kind === "picker") return (
    <Popover {...shown}>
      <PopoverTrigger asChild>{opener}</PopoverTrigger>
      <PopoverContent {...named}>{inside}</PopoverContent>
    </Popover>
  )
  if (kind === "dialog") return (
    <Dialog {...shown}>
      {button && <DialogTrigger asChild>{opener}</DialogTrigger>}
      <DialogContent {...named}><DialogTitle>{id}</DialogTitle>{inside}</DialogContent>
    </Dialog>
  )
  if (kind === "sheet") return (
    <Sheet {...shown}>
      {button && <SheetTrigger asChild>{opener}</SheetTrigger>}
      <SheetContent {...named}><SheetTitle>{id}</SheetTitle>{inside}</SheetContent>
    </Sheet>
  )
  if (kind === "confirm") return (
    <AlertDialog {...shown}>
      {button && <AlertDialogTrigger asChild>{opener}</AlertDialogTrigger>}
      <AlertDialogContent data-overlay={id}><AlertDialogTitle>{id}</AlertDialogTitle><AlertDialogDescription>Sure?</AlertDialogDescription><AlertDialogCancel>No</AlertDialogCancel><Button id={id + "-pick"} onClick={onPick}>Yes</Button>{children}</AlertDialogContent>
    </AlertDialog>
  )
  return (
    <>
      {button && <Button id={id} data-morph={"row-" + id} onClick={() => (shown.onOpenChange ?? setCard)(true)}>{id}</Button>}
      <DetailCard open={shown.open ?? card} onOpenChange={shown.onOpenChange ?? setCard} container={null} layoutId={"row-" + id} title={id}><div data-overlay={id}>{inside}</div></DetailCard>
    </>
  )
}

/** Opened by a key while he is somewhere else, as the lists' own keys open their pickers. Press F1 for the first kind, and so on. */
function ByKey() {
  const [open, setOpen] = useState<Kind>()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const kind = kinds[["F1", "F2", "F3", "F4", "F6", "F7"].indexOf(e.key)]
      if (kind) { e.preventDefault(); setOpen(kind) }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
  return kinds.map((kind) => <Overlay key={kind} kind={kind} id={kind + "-key"} button={false} open={open === kind} onOpenChange={(on) => setOpen(on ? kind : undefined)} />)
}

/** Something picked in a menu or picker that opens something else, closing what he picked it in. */
function Leads({ from, to }: { from: Kind; to: Kind }) {
  const [at, setAt] = useState<"from" | "to">()
  const id = from + "-to-" + to
  return (
    <>
      <Overlay kind={from} id={id} open={at === "from"} onOpenChange={(on) => setAt((was) => on ? "from" : was === "from" ? undefined : was)} onPick={() => setAt("to")} />
      <Overlay kind={to} id={id + "-next"} button={false} open={at === "to"} onOpenChange={(on) => setAt(on ? "to" : undefined)} />
    </>
  )
}

/** A pick that puts a new box on the page with the cursor in it, as Reply does. */
function Replies({ from }: { from: Kind }) {
  const [box, setBox] = useState(false)
  const [open, setOpen] = useState(false)
  return <><Overlay kind={from} id={from + "-reply"} open={open} onOpenChange={setOpen} onPick={() => { setOpen(false); setBox(true) }} />{box && <textarea autoFocus aria-label={from + " reply"} />}</>
}

/** A card with a box that asks for the cursor, drawn in the page's own element as the app's cards are. */
function Writes({ container }: { container: HTMLElement | null }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button id="writes" onClick={() => setOpen(true)}>writes</Button>
      <DetailCard open={open} onOpenChange={setOpen} container={container} layoutId="row-writes" title="writes"><div data-overlay="writes"><textarea autoFocus aria-label="Words" /></div></DetailCard>
    </>
  )
}

function Page() {
  const [pressed, setPressed] = useState(0)
  const [container, setContainer] = useState<HTMLElement | null>(null)
  return (
    <main ref={setContainer} data-page style={{ padding: 16, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
      <input aria-label="Note" />
      {["a", "b"].map((row) => kinds.map((kind) => <Overlay key={kind + row} kind={kind} id={kind + "-" + row} />))}
      <input aria-label="Box" />
      <div style={{ width: "100%", display: "flex", gap: 8, flexWrap: "wrap" }}>
        {(["dialog", "sheet", "confirm", "card"] as const).map((outer) => (
          <Overlay key={outer} kind={outer} id={outer + "-with"}>
            {kinds.map((kind) => <Overlay key={kind} kind={kind} id={outer + "-with-" + kind} />)}
          </Overlay>
        ))}
        {(["menu", "picker"] as const).map((from) => kinds.filter((to) => to !== "menu" && to !== "picker").map((to) => <Leads key={from + to} from={from} to={to} />))}
        {kinds.map((kind) => <Replies key={kind} from={kind} />)}
        <Writes container={container} />
        <ByKey />
        <div id="details" tabIndex={-1} style={{ width: 600, paddingBottom: 40 }}><Field id="from" /><Field id="to" /></div>
      </div>
      <button id="far" style={{ position: "fixed", left: 24, bottom: 24, width: 160, height: 40 }} onClick={() => setPressed(pressed + 1)}>Pressed {pressed}</button>
    </main>
  )
}

/** A box whose choices open beside it while he types in it, like the times in an event's details. */
function Field({ id }: { id: string }) {
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const { inputProps, notePress, noteReturnFocus } = useFieldPopover({ inputRef: input, open, onEnter: () => setOpen(true), onCommit: () => {}, onRestore: () => {}, onClose: () => setOpen(false) })
  return (
    <Popover open={open}>
      <span onPointerDown={notePress} style={{ position: "relative" }}>
        <PopoverTrigger asChild disabled><button type="button" tabIndex={-1} aria-hidden className="pointer-events-none absolute inset-0 opacity-0" /></PopoverTrigger>
        <input ref={input} id={id} {...inputProps} />
      </span>
      <PopoverContent data-overlay={id} {...{ [FIELD_POPOVER_ATTRIBUTE]: "" }} className="animate-none!" onMouseDown={(e) => e.preventDefault()} onFocusCapture={() => {
        if (document.activeElement === input.current) return
        noteReturnFocus()
        input.current?.focus({ preventScroll: true })
      }}>Choices</PopoverContent>
    </Popover>
  )
}

createRoot(document.getElementById("root")!).render(<StrictMode><MotionConfig reducedMotion="user"><Page /></MotionConfig></StrictMode>)
