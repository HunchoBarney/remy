// @vitest-environment happy-dom
import { act, StrictMode, useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { DetailCard } from "@/components/detail-card"
import { EventDetailTimeField } from "@/components/event-detail-time-field"
import { pick, toPage } from "./cursor"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// happy-dom cancels Web Animations by rejecting their promise, which Motion leaves unhandled; let Motion animate in JS instead.
delete (Element.prototype as Partial<Element>).animate

let unmount = () => {}
afterEach(() => unmount())

let show: (open: boolean) => void, keep: (box: boolean) => void
function Page({ alert }: { alert: boolean }) {
  const [open, setOpen] = useState(false)
  const [box, setBox] = useState(true)
  show = setOpen
  keep = setBox
  return (
    <main data-page>
      {box && <textarea />}
      <input />
      {alert
        ? <AlertDialog open={open} onOpenChange={setOpen}><AlertDialogContent aria-describedby={undefined}><AlertDialogTitle>Sure?</AlertDialogTitle><AlertDialogCancel>No</AlertDialogCancel></AlertDialogContent></AlertDialog>
        : <Dialog open={open} onOpenChange={setOpen}><DialogContent aria-describedby={undefined}><DialogTitle>Search</DialogTitle><button>Yes</button></DialogContent></Dialog>}
      <Dialog><DialogTrigger>Add</DialogTrigger><DialogContent aria-describedby={undefined}><DialogTitle>Add one</DialogTitle></DialogContent></Dialog>
    </main>
  )
}

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)) })
async function mount(alert = false) {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<StrictMode><Page alert={alert} /></StrictMode>))
  const box = el.querySelector("textarea")!
  box.focus()
  return { el, box, page: el.querySelector("main")!, input: el.querySelector("input")! }
}
const dialog = () => document.querySelector("[role=dialog], [role=alertdialog]")
const escape = async () => {
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
  await settle()
}

it.each([false, true])("puts the cursor back where it was when a dialog nothing on the page opened closes (asks first: %s)", async (alert) => {
  const { box } = await mount(alert)
  await act(async () => show(true))
  await settle()
  expect(dialog()!.contains(document.activeElement)).toBe(true)
  await escape()
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(box)
})

it("puts it on the page when where it was has gone", async () => {
  const { page } = await mount()
  await act(async () => show(true))
  await settle()
  await act(async () => keep(false))
  await escape()
  expect(document.activeElement).toBe(page)
})

it("lets the page hold it only until he clicks or moves on, so a click on blank space still scrolls", async () => {
  const { page, input } = await mount()
  expect(page.hasAttribute("tabindex")).toBe(false)
  toPage()
  expect(document.activeElement).toBe(page)
  input.dispatchEvent(new Event("pointerdown", { bubbles: true }))
  expect(page.hasAttribute("tabindex")).toBe(false)
  toPage()
  input.focus()
  expect(page.hasAttribute("tabindex")).toBe(false)
})

it("leaves it where something else took it", async () => {
  const { input } = await mount()
  await act(async () => show(true))
  await settle()
  await act(async () => { flushSync(() => show(false)); input.focus() })
  await settle()
  expect(document.activeElement).toBe(input)
})

it("goes back to the button a dialog has of its own", async () => {
  const { el } = await mount()
  const add = [...el.querySelectorAll("button")].find((button) => button.textContent === "Add")!
  add.focus()
  await act(async () => add.click())
  await settle()
  expect(dialog()!.contains(document.activeElement)).toBe(true)
  await escape()
  expect(document.activeElement).toBe(add)
})

it("moves it to the page a pick opened, and back where it was when the pick opened nothing", async () => {
  const { box, page } = await mount()
  let at = "home"
  await act(async () => show(true))
  await settle()
  await act(async () => pick(() => show(false), () => {}, () => at))
  await settle()
  expect(document.activeElement).toBe(box)
  await act(async () => show(true))
  await settle()
  await act(async () => pick(() => show(false), () => { at = "notes" }, () => at))
  await settle()
  expect(document.activeElement).toBe(page)
})

const kinds = {
  Menu: () => <DropdownMenu><DropdownMenuTrigger>Menu</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Yes</DropdownMenuItem></DropdownMenuContent></DropdownMenu>,
  Picker: () => <Popover><PopoverTrigger>Picker</PopoverTrigger><PopoverContent><button>Yes</button></PopoverContent></Popover>,
  Dialog: () => <Dialog><DialogTrigger>Dialog</DialogTrigger><DialogContent aria-describedby={undefined}><DialogTitle>Dialog</DialogTitle></DialogContent></Dialog>,
  Sheet: () => <Sheet><SheetTrigger>Sheet</SheetTrigger><SheetContent aria-describedby={undefined}><SheetTitle>Sheet</SheetTitle></SheetContent></Sheet>,
  Confirm: () => <AlertDialog><AlertDialogTrigger>Confirm</AlertDialogTrigger><AlertDialogContent aria-describedby={undefined}><AlertDialogTitle>Sure?</AlertDialogTitle><AlertDialogCancel>No</AlertDialogCancel></AlertDialogContent></AlertDialog>,
}
const over = () => document.activeElement!.closest("[data-over]")
async function row() {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<StrictMode><main data-page>{Object.entries(kinds).map(([name, Kind]) => <Kind key={name} />)}<input /></main></StrictMode>))
  const button = (name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!
  // A menu opens as the press goes down, and the others when it comes up.
  const press = (name: string) => act(async () => {
    button(name).focus()
    if (name === "Menu") button(name).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    else button(name).click()
  })
  return { button, press, input: el.querySelector("input")! }
}

it.each(Object.keys(kinds))("gives the cursor back to the button of a %s, and leaves what he opens next alone", async (name) => {
  const { button, press } = await row()
  await press(name)
  await settle()
  expect(over()).not.toBeNull()
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
  expect(document.activeElement).toBe(button(name))
  const next = name === "Picker" ? "Dialog" : "Picker"
  await press(next)
  await settle()
  expect(document.querySelectorAll("[data-over]")).toHaveLength(1)
  expect(over()).not.toBeNull()
  await escape()
  expect(document.activeElement).toBe(button(next))
})

it("gives the cursor to a menu's new button when what he picked drew the menu and its button anew", async () => {
  let pickOne: () => void
  function Box() {
    const [open, setOpen] = useState(false)
    const [to, setTo] = useState("Everyone")
    pickOne = () => setTo("Ada")
    return <main data-page><DropdownMenu key={to} open={open} onOpenChange={setOpen}><DropdownMenuTrigger>{to}</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Ada</DropdownMenuItem></DropdownMenuContent></DropdownMenu></main>
  }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<Box />))
  await act(async () => { el.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) })
  await act(async () => pickOne())
  await settle()
  expect(over()).not.toBeNull()
  await escape()
  expect(document.activeElement).toBe(el.querySelector("button"))
  expect(document.activeElement!.textContent).toBe("Ada")
})

it("leaves the cursor alone when what closes never had it, as with the choices under a box he types in", async () => {
  const taken: Element[] = []
  let choices: (open: boolean) => void
  function Field() {
    const [open, setOpen] = useState(false)
    choices = setOpen
    return <main data-page><input onFocus={(e) => taken.push(e.currentTarget)} /><Popover open={open} onOpenChange={setOpen}><PopoverTrigger>Pick</PopoverTrigger><PopoverContent onOpenAutoFocus={(e) => e.preventDefault()}>Choices</PopoverContent></Popover></main>
  }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<Field />))
  el.querySelector("input")!.focus()
  await act(async () => choices(true))
  await settle()
  expect(document.querySelector("[data-over]")).not.toBeNull()
  await act(async () => choices(false))
  await settle()
  expect(document.querySelector("[data-over]")).toBeNull()
  expect(document.activeElement).toBe(el.querySelector("input"))
  expect(taken).toHaveLength(1)
})

async function draw(page: ReactNode) {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<StrictMode><main data-page>{page}</main></StrictMode>))
  return el
}

it("lets go of a time in an event's details when he clicks beside it", async () => {
  const nine = { date: new Date(2026, 11, 24, 9), label: "9 AM" }
  function Details() {
    const panel = useRef<HTMLDivElement>(null)
    return <div ref={panel} tabIndex={-1} id="details"><EventDetailTimeField value={nine.date} getOptions={() => [nine]} getMatches={() => [nine]} onCommit={() => true} formatValue={() => nine.label} label="Start" testId="start" panelRef={panel} leading={null} /></div>
  }
  const el = await draw(<Details />)
  const list = () => document.querySelector("[data-over]")
  await act(async () => el.querySelector("input")!.focus())
  await settle()
  expect(list()).not.toBeNull()
  expect(document.activeElement).toBe(el.querySelector("input"))
  await act(async () => el.querySelector("input")!.blur())
  expect(list()).toBeNull()
  expect(document.activeElement).toBe(document.body)
  await act(async () => el.querySelector("input")!.focus())
  await settle()
  await act(async () => el.querySelector<HTMLElement>("#details")!.focus())
  await settle()
  expect(list()).toBeNull()
  expect(document.activeElement).toBe(el.querySelector("#details"))
})

it("goes to the page, not to a button he never pressed, when a key opened its picker with the cursor nowhere", async () => {
  let pickOne: (open: boolean) => void
  function Row() {
    const [open, setOpen] = useState(false)
    pickOne = setOpen
    return <Popover open={open} onOpenChange={setOpen}><PopoverTrigger>Move</PopoverTrigger><PopoverContent><button>Done</button></PopoverContent></Popover>
  }
  const el = await draw(<Row />)
  await act(async () => pickOne(true))
  await settle()
  expect(over()).not.toBeNull()
  await escape()
  expect(document.activeElement).toBe(el.querySelector("main"))
})

it("goes to the page when a dialog that never took the cursor closes and it was nowhere", async () => {
  function Editor() {
    const [open, setOpen] = useState(false)
    show = setOpen
    return <Dialog open={open} onOpenChange={setOpen}><DialogContent aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}><DialogTitle>Edit event</DialogTitle></DialogContent></Dialog>
  }
  const el = await draw(<Editor />)
  await act(async () => show(true))
  await settle()
  expect(document.activeElement).toBe(document.body)
  await escape()
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(el.querySelector("main"))
})

it("goes to the page when a dialog that never took the cursor closes and what had it is gone", async () => {
  let gone: () => void
  function Editor() {
    const [open, setOpen] = useState(false)
    const [there, setThere] = useState(true)
    show = setOpen
    gone = () => setThere(false)
    return <>{there && <button>Lunch</button>}<Dialog open={open} onOpenChange={setOpen}><DialogContent aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}><DialogTitle>Edit event</DialogTitle></DialogContent></Dialog></>
  }
  const el = await draw(<Editor />)
  el.querySelector("button")!.focus()
  await act(async () => show(true))
  await settle()
  await act(async () => gone())
  await escape()
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(el.querySelector("main"))
})

let card: (id: string | undefined) => void, column: (name: string) => void, chat: (on: boolean) => void
function Board() {
  const [id, setId] = useState<string>()
  const [at, setAt] = useState("todo")
  const [box, setBox] = useState(false)
  card = setId
  column = setAt
  chat = setBox
  return (
    <main data-page>
      <button key={at} data-morph="issue-1">Issue 1</button>
      {box && <textarea autoFocus />}
      {/* Its card, once closed, no longer knows which issue it showed. */}
      {id
        ? <DetailCard open onOpenChange={() => setId(undefined)} container={null} layoutId={"issue-" + id} title={"Issue " + id} />
        : <DetailCard open={false} onOpenChange={() => {}} container={null} layoutId="issue-none" title="" />}
      <Dialog open={at === "searching"}><DialogContent aria-describedby={undefined}><DialogTitle>Search</DialogTitle></DialogContent></Dialog>
    </main>
  )
}
async function board() {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<StrictMode><Board /></StrictMode>))
  el.querySelector("button")!.focus()
  await act(async () => card("1"))
  await settle()
  expect(document.activeElement!.matches("[data-detail-card]")).toBe(true)
  return el
}

it("goes to a card's row where the row is now, when the one that opened it has gone", async () => {
  const el = await board()
  await act(async () => column("doing"))
  await escape()
  expect(document.activeElement).toBe(el.querySelector("[data-morph=issue-1]"))
})

it("goes to the card a pick changed, not the page behind it", async () => {
  await board()
  let place = "1"
  await act(async () => column("searching"))
  await settle()
  await act(async () => pick(() => column("todo"), () => { place = "2"; card("2") }, () => place))
  await settle()
  expect(document.activeElement!.matches("[data-detail-card]")).toBe(true)
  expect(document.activeElement!.textContent).toContain("Issue 2")
})

it("stays on the open card when the page a pick opened has a box that takes the cursor", async () => {
  const el = await board()
  let place = "home"
  await act(async () => column("searching"))
  await settle()
  await act(async () => pick(() => column("todo"), () => { place = "chat"; chat(true) }, () => place, () => el.querySelector("textarea")!.focus()))
  await settle()
  expect(document.activeElement!.matches("[data-detail-card]")).toBe(true)
  await escape()
  expect(document.activeElement!.closest("[data-page]")).not.toBeNull()
})

function Layers({ under, over }: { under: "card" | "confirm"; over: "card" | "sheet" | "menu" }) {
  const [open, setOpen] = useState(false)
  const top = over === "card"
    ? <><button id="over" onClick={() => setOpen(true)}>Over</button><DetailCard open={open} onOpenChange={setOpen} container={null} layoutId="over" title="Over" /></>
    : over === "sheet"
      ? <Sheet><SheetTrigger id="over">Over</SheetTrigger><SheetContent aria-describedby={undefined}><SheetTitle>Over</SheetTitle></SheetContent></Sheet>
      : <DropdownMenu><DropdownMenuTrigger id="over">Over</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Over</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
  const [card, setCard] = useState(true)
  return under === "card"
    ? <DetailCard open={card} onOpenChange={setCard} container={null} layoutId="under" title="Under">{top}</DetailCard>
    : <AlertDialog defaultOpen><AlertDialogContent aria-describedby={undefined}><AlertDialogTitle>Under</AlertDialogTitle>{top}</AlertDialogContent></AlertDialog>
}

it.each([["confirm", "card"], ["card", "sheet"], ["card", "card"], ["card", "menu"]] as const)("closes only what is on top when Escape comes as it opens (over a %s, a %s)", async (under, over) => {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  await act(async () => root.render(<StrictMode><Layers under={under} over={over} /></StrictMode>))
  await settle()
  const open = () => document.querySelectorAll("[role=dialog][data-state=open], [role=alertdialog][data-state=open], [role=menu][data-state=open]").length
  const button = document.querySelector<HTMLElement>("#over")!
  button.focus()
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  // Outside act, as in a browser, what a press opens is there at once and the rest of React's work comes later.
  env.IS_REACT_ACT_ENVIRONMENT = false
  if (over === "menu") button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }))
  else button.click()
  await Promise.resolve()
  expect(open()).toBe(2)
  // Browsers keep what is being answered in window.event; happy-dom doesn't.
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
  Object.assign(window, { event })
  document.activeElement!.dispatchEvent(event)
  Object.assign(window, { event: undefined })
  await new Promise((done) => setTimeout(done, 20))
  env.IS_REACT_ACT_ENVIRONMENT = true
  await settle()
  expect(open()).toBe(1)
  expect(document.activeElement).toBe(document.querySelector("#over"))
  await escape()
  expect(open()).toBe(0)
})
