import { act, StrictMode, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { vi } from "vitest"
import type { CodeClient, CodeCommand, CodeSnapshot, CodeThread } from "@/bridge/code"
import { changes, pullRequest, store, task } from "./harness-fixture"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export { changes, pullRequest, store, task }

/** A stand-in for the Mac: records commands, and answers with whatever `on` says or nothing. */
export function mountCode(view: (client: CodeClient) => ReactNode, initial: Partial<CodeSnapshot> = {}) {
  let state: CodeSnapshot = {
    harness: true, folders: [store], threads: [task], codex: "ready", claude: "unavailable", modes: ["ask", "edit"], revision: 1,
    github: { state: "connected" }, ...initial,
  }
  const listeners = new Set<() => void>()
  const push = (update: Partial<CodeSnapshot>) => {
    state = { ...state, ...update, revision: state.revision + 1 }
    listeners.forEach(fn => fn())
  }
  const change = (patch: Partial<CodeThread>, id = task.id) => push({ threads: state.threads.map(t => t.id === id ? { ...t, ...patch } : t) })
  const answers: Partial<Record<CodeCommand["type"], (command: never) => unknown>> = {}
  const send = vi.fn(async (command: CodeCommand) => { await answers[command.type]?.(command as never) })
  const client: CodeClient = {
    getSnapshot: () => state, subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
    send, consumeOpen: () => push({ open: undefined }), kept: { drafts: {} },
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<StrictMode>{view(client)}</StrictMode>))
  const find = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role=menuitem], [role=menuitemradio], [role=option], [role=switch]")]
    .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name)
  const button = (name: string) => {
    const found = find(name)
    if (!found) throw new Error(`Missing button: ${name}`)
    return found as HTMLButtonElement
  }
  const field = (name: string) => document.querySelector<HTMLTextAreaElement | HTMLInputElement>(`textarea[aria-label="${name}"], input[aria-label="${name}"]`)!
  return {
    el, client, send, push, change, find, button, field,
    on: <T extends CodeCommand["type"]>(type: T, answer: (command: Extract<CodeCommand, { type: T }>) => unknown) => { answers[type] = answer as never },
    /** Commands he caused, without what a part reads for itself when it opens. */
    asked: () => send.mock.calls.map(([command]) => command).filter(c => !["open", "changes", "pullRequest", "comments", "diff"].includes(c.type)),
    click: (name: string) => act(async () => { button(name).click() }),
    /** Radix menus open on pointer down. */
    menu: (name: string) => act(async () => { button(name).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })) }),
    type: (name: string, text: string) => act(async () => {
      const input = field(name)
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, text)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }),
    key: (name: string, init: KeyboardEventInit) => act(async () => { field(name).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })) }),
    text: () => document.body.textContent ?? "",
    unmount: () => { act(() => root.unmount()); el.remove() },
  }
}
export type Mounted = ReturnType<typeof mountCode>
/** A reply the test decides when to give. */
export function held() {
  let resolve = () => {}, reject = (_: Error) => {}
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
