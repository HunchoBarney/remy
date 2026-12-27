import { expect, it } from "vitest"
import type { Runner } from "../../../../../brain/src/core-contract"
import { coderFor, coders, NO_CODER, NO_REPO, refusal } from "./from-core"
import type { Agent, Project } from "./model"

const runner = (id: string, created_at: number, more: Partial<Runner> = {}): Runner => ({ id, name: id, kind: "pc", engines: ["codex"], parallel: 1, online: true, revision: 1, created_at, updated_at: created_at, ...more })
const project = (...on: string[]): Project => ({ id: "p", name: "p", key: "P", repos: [], branch: "main", folders: on.map((id) => ({ runner: id, name: "p" })) })
const pick = (list: Runner[], ...more: [Project?, Agent?]) => coderFor(coders(list), ...more)?.id

it("lists every computer that can code, his own included, the newest first", () => {
  const list = coders([runner("brain", 9, { kind: "brain" }), runner("dev_mac", 1, { kind: "mac" }), runner("dev_new", 4, { engines: [] }), runner("rnr_a", 2), runner("rnr_b", 2, { online: false })])
  expect(list).toEqual([{ id: "rnr_b", name: "rnr_b", kind: "pc", online: false }, { id: "rnr_a", name: "rnr_a", kind: "pc", online: true }, { id: "dev_mac", name: "dev_mac", kind: "mac", online: true }])
})

it("keeps the runner’s reported name separate from the nickname, including after another PC reconnects", () => {
  const first = runner("rnr_a", 1, { name: "OFFICE-PC", nickname: "Work" })
  const second = runner("rnr_b", 2, { name: "OFFICE-PC", nickname: "Home" })
  const names = (rows: Runner[]) => coders(rows).map(({ id, name }) => [id, name])
  expect(names([first, second])).toEqual([["rnr_b", "Home"], ["rnr_a", "Work"]])
  expect(names([{ ...second, online: false }, first])).toEqual(names([first, second]))
  expect(names([first, { ...second, nickname: "Work" }])).toEqual([["rnr_b", "2 · Work"], ["rnr_a", "1 · Work"]])
  expect(names([first, { ...second, nickname: undefined }])).toEqual([["rnr_b", "OFFICE-PC"], ["rnr_a", "Work"]])
})

it("reserves literal names before numbering duplicates, regardless of incoming order", () => {
  const list = ["Work", "Work", "1 · Work"].map((nickname, i) => runner("rnr_" + i, i, { nickname }))
  expect(coders(list).map((c) => c.name)).toEqual(["1 · Work", "3 · Work", "2 · Work"])
  expect(coders([...list].reverse())).toEqual(coders(list))
})

it("reserves names as rendered, including runs of whitespace", () => {
  const list = ["Work", "Work", "1  · Work", "Home  office", "Home office"].map((nickname, i) => runner("rnr_" + i, i, { nickname }))
  const shown = coders(list).map((c) => c.name.replace(/\s+/g, " "))
  expect(shown).toEqual(["2 · Home office", "1 · Home office", "1 · Work", "3 · Work", "2 · Work"])
})

it("uses the linked PC's nickname while paired without giving it to a second matching runner", () => {
  const pc = { id: "linked", name: "Windows", kind: "windows" as const, computer: "study-pc", nickname: "Work" }
  const coding = runner("rnr_a", 1, { name: "STUDY-PC" })
  expect(coders([coding], [pc])[0]).toMatchObject({ id: "rnr_a", name: "Work" })
  expect(coders([{ ...coding, online: false }], [pc])[0].name).toBe("Work")
  expect(coders([coding, { ...coding, id: "rnr_b" }], [pc]).map((c) => c.name)).toEqual(["2 · STUDY-PC", "1 · STUDY-PC"])
})

it.each([1, 2])("never lends an install nickname to %i coding connection(s) with ambiguous ownership", (count) => {
  const devices = ["Home", "Work"].map((nickname, i) => ({ id: String(i), kind: "windows" as const, computer: "study-pc", name: "PC", nickname, online: !i }))
  const rows = [runner("rnr_one", 1, { name: "STUDY-PC" }), runner("rnr_two", 2, { name: "STUDY-PC", online: false })].slice(0, count)
  const names = (list: Runner[]) => coders(list, devices).map((c) => c.name)
  expect(names(rows)).toEqual(count === 1 ? ["STUDY-PC"] : ["2 · STUDY-PC", "1 · STUDY-PC"])
  expect(names(rows.map((r) => ({ ...r, online: true })).reverse())).toEqual(names(rows))
})

it("starts on one that has the project, then one that's online, then the newest", () => {
  const list = [runner("old", 1), runner("away", 2, { online: false }), runner("new", 3)]
  expect(pick(list)).toBe("new")
  expect(pick(list, project("old"))).toBe("old")
  expect(pick(list, project("away")), "having the project comes before being online, as in Chat").toBe("away")
  expect(pick(list, project("away", "old"))).toBe("old")
  expect(pick(list.map((r) => ({ ...r, online: false })))).toBe("new")
  expect(pick([])).toBeUndefined()
})

it("starts on the bot's own computer while that one can code", () => {
  const bot = { runner_id: "away" } as Agent, app = { ...project("old"), repo: "him/app" }
  const list = [runner("old", 1), runner("away", 2, { online: false })]
  expect(pick(list, app, bot)).toBe("away")
  expect(pick(list.slice(0, 1), app, bot)).toBe("old")
})

it("doesn't start on a computer with nothing of the project to work on", () => {
  const [mac, pc] = [runner("mac", 1), runner("pc", 2)], folder = project("mac")
  expect(pick([mac, pc], folder, { runner_id: "pc" } as Agent), "the bot's own can't").toBe("mac")
  const [a, b] = coders([mac, pc])
  expect([refusal(a, folder), refusal(b, folder), refusal(undefined, folder)]).toEqual([NO_REPO, undefined, NO_CODER])
  expect(refusal(a, { ...folder, repo: "him/app" })).toBeUndefined()
})
