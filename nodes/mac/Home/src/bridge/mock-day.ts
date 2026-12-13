import type { AgendaItem, CalEvent, Confirm, ConnectedApp, FeedItem, Place, Run, Turn, Weather } from "./types"

export function dayScene(data: { place: Place; apps: ConnectedApp[]; events: CalEvent[]; agenda: AgendaItem[]; runs: Run[]; confirms: Confirm[]; turns: Turn[]; feed: FeedItem[] }, now: number) {
  const at = (h: number, m = 0) => new Date(now).setHours(h, m, 0, 0)
  data.place.source = "set"
  data.apps = data.apps.filter((app) => app.status === "connected")
  data.turns = []
  data.confirms = []
  data.runs = data.runs.filter((r) => r.id !== "run-nopa")
  const today = data.events.filter((e) => e.id === "design-review" || (e.start >= at(0) && e.end < now))
  today.push({ id: "mac:climb", calendar: "mac:home", title: "Climbing", start: at(18, 30), end: at(20), leave_by: at(18, 5), travel: "20 min drive", place: "Mission Cliffs" })
  data.events = [...today, ...data.events.filter((e) => e.start >= at(24) || e.end <= at(0))]
  data.agenda = today.map((e) => ({ id: e.id, kind: "event", calendar: e.calendar, title: e.title, at: e.start, end: e.end, place: e.place, link: e.link }))
  data.feed.unshift({
    id: "gmail:dinner", app: "gmail", kind: "reply", from: { name: "Maya" }, rank: 0, at: at(13, 35),
    title: "Nopa for two at 7 PM?", snippet: "Climbing ends at 8. Shall we try for 8:30 instead?",
  })
}

export function sampleWeather(now: number): Weather {
  return {
    at: now, units: "f", place: { city: "San Francisco", source: "set" },
    credit: { name: "Sample", url: "" },
    now: { temp: 53, code: 2, feels: 51, text: "Partly cloudy", wind: 7, humidity: 60 },
    today: { high: 56, low: 43, rain: 0, sunrise: new Date(now).setHours(7, 0), sunset: new Date(now).setHours(16, 50) },
    hours: [53, 52, 50, 48, 47, 46].map((temp, i) => ({ at: new Date(now).setHours(15 + i, 0, 0, 0), temp, code: i < 3 ? 2 : 3, rain: 0, rain_chance: 0 })),
    days: [],
  }
}
