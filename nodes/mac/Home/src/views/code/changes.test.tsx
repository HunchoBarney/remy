// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import Changes from "./changes"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("keeps unchanged boundary lines out of deleted text and renders a read-only diff", () => {
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    act(() => root.render(<Changes patch={"--- a/task\n+++ b/task\n@@ -1 +1,2 @@\n unchanged\n+<script>run()</script>\n"} />))
    expect(el.querySelector(".cm-content")).not.toBeNull()
    expect(el.querySelector(".cm-deletedChunk")?.textContent ?? "").not.toContain("unchanged")
    expect(el.querySelector("script,[contenteditable=true],.cm-chunkButtons")).toBeNull()
    expect(el.textContent).toContain("<script>run()</script>")
    act(() => root.render(<Changes patch={"unparsed <script>text</script>"} />))
    expect(el.querySelector("pre")?.textContent).toBe("unparsed <script>text</script>")
    expect(el.querySelector("script")).toBeNull()
  } finally {
    act(() => root.unmount())
    el.remove()
  }
})
