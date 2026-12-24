// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { useWork, WorkProvider, WorkStore } from "@/work/store"
import { repoName, Repositories } from "./repos"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); source.dispose() })

const Shown = () => <Repositories project={useWork().projects.find((p) => p.id === "remy")!} />

async function open() {
  const run = vi.spyOn(source, "run")
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<RemyProvider client={new RemyClient({ send: vi.fn(), subscribe: () => () => {} })}><WorkProvider store={new WorkStore(source, () => {})}><Shown /></WorkProvider></RemyProvider>))
  const button = (name: string) => [...el.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const press = (name: string) => act(async () => button(name)!.click())
  const fill = (text: string) => act(async () => {
    const input = el.querySelector("input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const add = async (text: string) => {
    await fill(text)
    await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
  }
  const names = () => [...el.querySelectorAll("[title*='/']")].map((s) => s.textContent)
  return { el, run, button, press, fill, add, names }
}

it("reads owner/name, and the address of a repository, and nothing else", () => {
  for (const typed of ["him/app", " him/app ", "https://github.com/him/app", "github.com/him/app/", "https://github.com/him/app.git", "git@github.com:him/app.git"]) expect(repoName(typed)).toBe("him/app")
  for (const typed of ["app", "him/", "him/app/issues", "him/my app", "https://example.com/him/app", ""]) expect(repoName(typed)).toBeUndefined()
})

it("shows every repository of a project, and adds one", async () => {
  const { el, run, press, add, names } = await open()
  expect(names()).toEqual(["HunchoBarney/remy", "HunchoBarney/remy-skills"])
  await press("Add a repository")
  await add("remy-docs")
  expect(el.querySelector("[role=alert]")!.textContent).toBe("Write it as owner/name.")
  await add("hunchobarney/REMY")
  expect(el.querySelector("[role=alert]")!.textContent).toBe("hunchobarney/REMY is already here.")
  expect(run).not.toHaveBeenCalled()
  await add("https://github.com/HunchoBarney/remy-docs")
  expect(run).toHaveBeenLastCalledWith({ type: "project.repo", project: "remy", repo: "HunchoBarney/remy-docs" })
  expect(names()).toEqual(["HunchoBarney/remy", "HunchoBarney/remy-skills", "HunchoBarney/remy-docs"])
  expect(el.querySelector("input")).toBeNull()
})

it("keeps what he typed when it couldn't be added", async () => {
  const { el, run, press, add, names } = await open()
  run.mockRejectedValue(new Error("Remy is offline."))
  await press("Add a repository")
  await add("him/app")
  expect(el.querySelector("input")!.value).toBe("him/app")
  expect(names()).toEqual(["HunchoBarney/remy", "HunchoBarney/remy-skills"])
})

it("says so when no computer could work in a repository of that name", async () => {
  const { el, run, press, add } = await open()
  await press("Add a repository")
  for (const name of ["him/..", "him/app.git.git", "bad_owner/app", "him/.github", "him/" + "a".repeat(101)]) {
    await add(name)
    expect(el.querySelector("[role=alert]")!.textContent, name).toBe("Remy can’t use that name. Check it on GitHub.")
  }
  expect(run).not.toHaveBeenCalled()
})

it("leaves what he typed since alone when an earlier one couldn't be added", async () => {
  const { el, run, press, add, fill } = await open()
  let fail = (_: Error) => {}
  run.mockReturnValueOnce(new Promise((_, no) => { fail = no }))
  await press("Add a repository")
  await add("him/app")
  await press("Add a repository")
  await fill("him/site")
  await act(async () => fail(new Error("Remy is offline.")))
  expect(el.querySelector("input")!.value).toBe("him/site")
})

it("doesn't bring an earlier one back once he has opened and cleared it since", async () => {
  const { el, run, press, add, fill } = await open()
  let fail = (_: Error) => {}
  run.mockReturnValueOnce(new Promise((_, no) => { fail = no }))
  await press("Add a repository")
  await add("him/app")
  await press("Add a repository")
  await fill("him/site")
  await fill("")
  await act(async () => fail(new Error("Remy is offline.")))
  expect(el.querySelector("input")!.value).toBe("")
})

it("asks before it removes one", async () => {
  const { run, press, names } = await open()
  await press("Remove HunchoBarney/remy")
  expect(names()[0]).toBe("Remove HunchoBarney/remy?")
  await press("Cancel")
  expect(run).not.toHaveBeenCalled()
  await press("Remove HunchoBarney/remy")
  await press("Remove")
  expect(names()).toEqual(["HunchoBarney/remy-skills"])
})
