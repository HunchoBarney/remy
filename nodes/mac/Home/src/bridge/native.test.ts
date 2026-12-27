import { afterEach, expect, test, vi } from "vitest"
import { acknowledgeNativeView, nativeBridge } from "./native"

afterEach(() => vi.unstubAllGlobals())

test("carries the Work owner from the sender rather than the current page", () => {
  const postMessage = vi.fn()
  vi.stubGlobal("window", { remyHomeKey: "b", webkit: { messageHandlers: { remy: { postMessage } } } })
  const bridge = nativeBridge()
  const edit = { type: "core.change", id: "queued" }
  bridge.send(edit as never, "a")
  expect(postMessage).toHaveBeenLastCalledWith({ ...edit, workHome: "a" })
  bridge.send({ type: "hello", id: "start" })
  expect(postMessage).toHaveBeenLastCalledWith({ type: "hello", id: "start" })
})

test("a view behind an open dialog does not get a successful render acknowledgment", () => {
  const postMessage = vi.fn()
  const querySelector = vi.fn().mockReturnValueOnce({ role: "dialog" }).mockReturnValueOnce(null)
  vi.stubGlobal("document", { querySelector })
  vi.stubGlobal("window", { webkit: { messageHandlers: { remy: { postMessage } } } })

  acknowledgeNativeView("settings", 1)
  expect(querySelector).toHaveBeenCalledWith('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
  expect(postMessage).toHaveBeenLastCalledWith({ type: "view.rendered", view: null, revision: 1 })

  acknowledgeNativeView("settings", 2)
  expect(postMessage).toHaveBeenLastCalledWith({ type: "view.rendered", view: "settings", revision: 2 })
})
