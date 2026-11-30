import { afterEach, expect, test, vi } from "vitest"
import { acknowledgeNativeView } from "./native"

afterEach(() => vi.unstubAllGlobals())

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
