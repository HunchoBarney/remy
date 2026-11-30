import { describe, expect, it } from "vitest"
import { mailSourceLinks } from "./mail-sources"

describe("mail source links", () => {
  it("uses the parsed hostname and normalizes duplicate links", () => {
    const links = mailSourceLinks([
      { url: "https://WWW.AirCanada.com:443" },
      { url: "https://www.aircanada.com/" },
      { url: "https://www.aircanada.com/check-in?scene=1" },
      { url: "https://www.ups.com/track/" },
    ])
    expect(links.map(({ hostname, href }) => [hostname, href])).toEqual([
      ["www.aircanada.com", "https://www.aircanada.com/"],
      ["www.aircanada.com", "https://www.aircanada.com/check-in?scene=1"],
      ["www.ups.com", "https://www.ups.com/track/"],
    ])
  })

  it("omits non-HTTPS, ambiguous, malformed, and credential-bearing links", () => {
    expect(mailSourceLinks([
      "http://www.ups.com/track/", "//www.ups.com/track/", "www.ups.com", "https:///www.ups.com",
      "javascript:void(0)", "file:///tmp/link", "data:text/plain,example", "https://", "https://[broken]",
      "https://www.ups.com@another.example/", "https://name:pass@another.example/",
      "https://www.ups.com\\@another.example/", "https://www.ups.\tcom/", " https://www.ups.com/",
    ].map((url) => ({ url })))).toEqual([])
  })
})
