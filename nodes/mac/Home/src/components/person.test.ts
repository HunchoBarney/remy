import { describe, expect, it } from "vitest"
import { initials } from "./person"

describe("initials", () => {
  it("never splits an emoji or a supplementary-plane letter in half", () => {
    expect(initials("🧑🏽‍💻 Dev Team", 2)).toBe("DT")
    expect(initials("𠮷野 家", 2)).toBe("𠮷家")
    expect(initials("🎉", 1)).toBe("🎉")
  })

  it("keeps ordinary names and channels as before", () => {
    expect(initials("Maya Chen", 2)).toBe("MC")
    expect(initials("#standup", 1)).toBe("S")
  })
})
