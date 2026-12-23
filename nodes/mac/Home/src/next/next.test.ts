import { namesPerson } from "./person"
import { expect, it } from "vitest"
import { emptyWork, type Agent, type Issue, type Thread, type Work } from "@/work/model"
import { news } from "./alerts"
import { guessProject, taker } from "./ask"
import { matching } from "./code/issues"
import { arrange, move } from "./nav"
import { issuePlace, Route, threadPlace } from "./route"
import { ordered } from "./side"

const thread = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: id, agent: "patch", at: 0, ...more })
const issue = (id: string, more: Partial<Issue> = {}): Issue => ({ id, key: id, title: id, state: "todo", priority: 0, labels: [], threads: [], at: 0, ...more })
const agent = (id: string, more: Partial<Agent> = {}): Agent => ({ id, name: id, face: 0, kind: "code", role: "", instructions: "", ...more })
const work = (more: Partial<Work>): Work => ({ ...emptyWork, agents: [agent("remy", { kind: "lead" }), agent("patch", { project: "remy" })], projects: [{ id: "remy", name: "remy", key: "REM", repos: [], branch: "main" }, { id: "site", name: "remy-site", key: "SITE", repos: [], branch: "main" }], ...more })

it("comes back to where each area was left, and to its front page when asked twice", () => {
  const route = new Route()
  route.go({ area: "code", page: "chat", id: "a" })
  route.enter("mail")
  route.enter("code")
  expect(route.read()).toEqual({ area: "code", page: "chat", id: "a" })
  route.enter("code")
  expect(route.read()).toEqual({ area: "code" })
  route.step(-1)
  expect(route.read().id).toBe("a")
})

it("closes a card back to the page it opened over, and to its page when he came another way", () => {
  const route = new Route()
  route.go({ area: "calendar" })
  route.go({ area: "calendar", id: "a" })
  route.close()
  route.close()
  expect(route.read()).toEqual({ area: "calendar" })
  route.step(-1)
  expect(route.read()).toEqual({ area: "home" })
  route.go({ area: "calendar", id: "a" })
  route.close()
  expect(route.read()).toEqual({ area: "calendar" })
})

it("opens project work in Code and everything else in Home", () => {
  expect(threadPlace(thread("a", { project: "remy" })).area).toBe("code")
  expect(threadPlace(thread("a")).area).toBe("home")
  expect(issuePlace(issue("i", { project: "remy" }))).toMatchObject({ area: "code", page: "issues" })
  expect(issuePlace(issue("t"))).toMatchObject({ area: "home", page: "todos" })
})

it("alerts once for what needs him, ended or failed, and never for a child that simply finished", () => {
  const before = work({ threads: [thread("a", { state: "running" }), thread("b", { state: "running", parent: "a" }), thread("c", { state: "running" })] })
  const after = { ...before, threads: [thread("a", { state: "done" }), thread("b", { state: "done", parent: "a" }), thread("c", { state: "failed" })], requests: [{ id: "r", agent: "patch", kind: "question" as const, title: "Which word?", yes: "Answer", at: 0, thread: "b" }] }
  expect(news(before, after).map((a) => a.id)).toEqual(["request:r", "done:a", "failed:c"])
  expect(news(after, after)).toEqual([])
})

it("guesses a project only from words that name one or sound like code", () => {
  const w = work({})
  expect(guessProject("fix the flaky test in remy", w)?.id).toBe("remy")
  expect(guessProject("remind me to call remy", w)).toBeUndefined()
  expect(guessProject("the hero on remy-site is slow", w)?.id).toBe("site")
  expect(guessProject("email Mike about the kitchen", w)).toBeUndefined()
})

it("gives project work to that project's bot unless it is paused", () => {
  expect(taker(work({}), "remy")?.id).toBe("patch")
  expect(taker(work({}), "site")?.id).toBe("remy")
  expect(taker(work({ agents: [agent("remy"), agent("patch", { project: "remy", paused: true })] }), "remy")?.id).toBe("remy")
})

it("keeps his to-dos out of Code and other people's project work out of his to-dos", () => {
  const all = [issue("t", { assignee: "me" }), issue("r", { project: "remy" }), issue("m", { project: "remy", assignee: "me", due: 1 }), issue("s", { project: "site" })]
  expect(matching(all, "all").map((i) => i.id).sort()).toEqual(["m", "r", "s"])
  expect(matching(all, "all", "remy").map((i) => i.id).sort()).toEqual(["m", "r"])
  expect(matching(all, "mine", undefined, true).map((i) => i.id)).toEqual(["m", "t"])
})

it("puts a parent whose child needs him first", () => {
  const list = [thread("new", { state: "done", at: 9 }), thread("busy", { state: "running", at: 5 }), thread("parent", { state: "running", at: 1 }), thread("child", { state: "needs_you", parent: "parent" })]
  expect(ordered(list).map((t) => t.id)).toEqual(["parent", "busy", "new"])
})

it("keeps his order and hidden areas, and Home always there", () => {
  const { shown, hidden } = arrange({ order: ["code", "home"], hidden: ["home", "devices"] })
  expect(shown.some((a) => a.area === "home")).toBe(true)
  expect(hidden.map((a) => a.area)).toEqual(["devices"])
  const moved = arrange(move({ order: [], hidden: [] }, "code", -1)).shown.map((a) => a.area)
  expect(moved.indexOf("code")).toBeLessThan(moved.indexOf("mail"))
})

it("takes a first name for someone only while nobody else here has it", () => {
  const mike = { id: "1", name: "Mike Alvarez" }, other = { id: "2", name: "Mike Chen" }, jo = { id: "3", name: "Jo" }
  const alone = namesPerson(mike, [mike, jo]), shared = namesPerson(mike, [mike, other])
  expect([alone("Kitchen quote from Mike"), alone("Mikey’s birthday"), alone(undefined)]).toEqual([true, false, false])
  expect([shared("Kitchen quote from Mike"), shared("Send to Mike Alvarez")]).toEqual([false, true])
  expect(namesPerson(jo, [jo])("Jo called")).toBe(false)
  for (const name of ["Anne-Marie Smith", "O'Brien", "sam+news@example.com", "J.P. (work)"]) expect(namesPerson({ id: "4", name }, [])("Lunch with " + name.split(" ")[0])).toBe(true)
})
