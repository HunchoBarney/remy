// @vitest-environment happy-dom
import { act, useRef } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { useInlineEdit } from "./use-inline-edit"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach((fn) => fn()))

function Field({ value }: { value: string }) {
  const inputRef = useRef<HTMLInputElement>(null)
  return <input ref={inputRef} {...useInlineEdit({ inputRef, value, onCommit: (text) => text }).inputProps} />
}

it("keeps what he typed when the event's own words change under it, and follows them again after", () => {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host)
  cleanup.push(() => { act(() => root.unmount()); host.remove() })
  const show = (value: string) => act(() => root.render(<Field value={value} />))
  show("Review")
  const input = host.querySelector("input")!
  const type = (text: string) => {
    act(() => input.focus())
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  type("")
  show("New event")
  expect(input.value).toBe("")
  act(() => input.blur())
  expect(input.value).toBe("New event")
  show("Review")
  type("Retro")
  show("Retro")
  // The save is refused while he is still in the field
  show("Review")
  expect(input.value).toBe("Retro")
  act(() => input.blur())
  expect(input.value).toBe("Review")
  show("Retro")
  expect(input.value).toBe("Retro")
})
