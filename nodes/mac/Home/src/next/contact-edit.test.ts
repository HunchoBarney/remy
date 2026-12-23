import { expect, it } from "vitest"
import type { SavedContact } from "@/work/model"
import { changesOf, draftOf, enough, fieldsOf, problems } from "./contact-edit"

const dana: SavedContact = { id: "con_dana", name: "Dana Fox", company: "Northwind", emails: [{ value: "dana@example.com", label: "work" }], phones: [], birthday: "--02-29", photo: 7 }

it("saves only the fields he changed, and clears the ones he emptied", () => {
  const { set, was, clash, changed } = changesOf({ set: { name: " Dana  Fox-Lee ", company: "", notes: "  ", emails: [{ value: "dana@example.com", label: "work" }] }, seen: { name: "Dana Fox", company: "Northwind" } }, dana)
  expect(set).toEqual({ name: "Dana  Fox-Lee", company: null })
  expect(was).toEqual({ name: "Dana Fox", company: "Northwind" })
  expect([clash, changed]).toEqual([[], true])
  expect(changesOf({ set: { photo: undefined }, seen: { photo: 7 } }, dana).set).toEqual({ photo: null })
  expect(changesOf({ set: { name: "Dana Fox " }, seen: { name: "Dana Fox" } }, dana).changed).toBe(false)
})

it("names a field another device changed since he began on it, and no other", () => {
  const now = { ...dana, name: "Dana Reed", company: "Harbour" }
  const { clash, was } = changesOf({ set: { name: "Dana Fox-Lee" }, seen: { name: "Dana Fox" } }, now)
  expect(clash).toEqual(["name"])
  expect(was).toEqual({ name: "Dana Reed" })
  expect(changesOf({ set: { name: "Dana Reed" }, seen: { name: "Dana Fox" } }, now)).toMatchObject({ clash: [], changed: false })
})

it("says which field is wrong, and lets a birthday go without its year", () => {
  const wrong = (set: object) => problems({ ...fieldsOf(), ...set }, 2026)
  expect(wrong({ emails: [{ value: "a@example.com" }, { value: "nope" }], phones: [{ value: "call me" }] })).toEqual({ "emails:1": "Not an email address", "phones:0": "Not a phone number" })
  expect(wrong({ birthday: { month: "02", day: "29", year: "" } })).toEqual({})
  expect(wrong({ birthday: { month: "02", day: "29", year: "2023" } })).toEqual({ birthday: "Not a real day" })
  expect(wrong({ birthday: { month: "02", day: "", year: "" } })).toEqual({ birthday: "Needs a month and a day" })
  expect(wrong({ birthday: { month: "02", day: "03", year: "2040" } })).toEqual({ birthday: "Not a year" })
  expect(draftOf(fieldsOf(dana)).birthday).toBe("--02-29")
})

it("needs a name, a company, an address or a number", () => {
  expect(enough({ ...fieldsOf(), notes: "Only a note", name: "  " })).toBe(false)
  for (const set of [{ name: "Dana" }, { company: "Northwind" }, { emails: [{ value: "a@example.com" }] }, { phones: [{ value: "911" }] }]) expect(enough({ ...fieldsOf(), ...set })).toBe(true)
})
