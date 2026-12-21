import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { sampleWeather } from "@/bridge/mock-day"
import { WEATHER_MAX_AGE_MS } from "@/lib/weather"
import { RemyProvider } from "@/state"
import { WeatherChip } from "./weather"
import { InlineError } from "./inline-error"
import { PressRow, RowActions } from "./press-row"

const now = new Date(2026, 11, 10, 14).getTime()

describe("Home day strip controls", () => {
  it("renders cached weather and an actual departure without requesting anything", () => {
    const send = vi.fn()
    const client = new RemyClient({ send, subscribe: () => () => {} })
    const render = (at: number) => renderToStaticMarkup(
      <RemyProvider client={client}>
        <WeatherChip agenda={[]} now={at} departure={{ at: new Date(now).setHours(18, 5), title: "Climbing" }} />
      </RemyProvider>
    )
    client.state = { ...client.state, weather: null }
    expect(render(now)).toBe("")
    client.state = { ...client.state, weather: sampleWeather(now) }
    const html = render(now)
    expect(html).toContain("48° when you leave")
    expect(html).toContain("Climbing")
    expect(html).toContain("6:05 PM")
    expect(render(now + WEATHER_MAX_AGE_MS)).toBe("")
    expect(send).not.toHaveBeenCalled()
  })

  it("keeps the row's primary target separate from its action", () => {
    const html = renderToStaticMarkup(
      <PressRow label="Friday review" detail={{ kind: "feed", id: "review" }}>
        <span>Friday review</span>
        <RowActions><button>Reply</button></RowActions>
      </PressRow>
    )
    expect(html).toMatch(/<button[^>]*aria-label="Friday review"[^>]*><\/button>.*<button>Reply<\/button>/)
  })

  it("layers nested error controls above the full-row detail button", () => {
    const html = renderToStaticMarkup(
      <PressRow label="Friday review" detail={{ kind: "feed", id: "review" }}>
        <div><InlineError message="Could not snooze" onDismiss={vi.fn()} /></div>
      </PressRow>
    )
    expect(html).toMatch(/<button[^>]*z-\[1\][^>]*><\/button>.*role="alert".*aria-label="Dismiss"/)
    expect(html).toContain("[&amp;_[role=alert]]:relative")
    expect(html).toContain("[&amp;_[role=alert]]:z-[2]")
  })
})
