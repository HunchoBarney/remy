import { describe, expect, it, vi } from "vitest"
import { lengthSaid, type Missing, parseQuickEvent, type QuickLine, readQuickEvent, repeatedHour } from "./quick-event"

const june = (day: number, hour: number, minute = 0) => new Date(2026, 5, day, hour, minute).getTime()
const now = june(17, 12)

describe("Calendar quick add", () => {
  it("keeps a two-hour duration when the draft is written on spring-forward day", () => {
    vi.stubEnv("TZ", "America/Los_Angeles")
    try {
      const now = new Date(2026, 2, 8, 12).getTime()
      const start = new Date(2026, 2, 13, 15).getTime()
      expect(parseQuickEvent("Guitar Friday at 3 for 2 hours", now)).toEqual({ title: "Guitar", start, end: start + 7_200_000 })
      expect(parseQuickEvent("Guitar Sunday at 2:30am", new Date(2026, 2, 5, 12).getTime())).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("recognizes either occurrence of the repeated local hour", () => {
    vi.stubEnv("TZ", "America/Los_Angeles")
    try {
      expect(repeatedHour(Date.parse("2026-11-01T01:15:00-07:00"))).toBe(true)
      expect(repeatedHour(Date.parse("2026-11-01T01:15:00-08:00"))).toBe(true)
      expect(repeatedHour(Date.parse("2026-11-01T02:15:00-08:00"))).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("uses the next local Friday afternoon and the preview's 30-minute default", () => {
    const text = "  Guitar lesson Friday at 3  "
    const event = { title: "Guitar lesson", start: june(19, 15), end: june(19, 15, 30) }
    expect(parseQuickEvent(text, now)).toEqual(event)
    expect(parseQuickEvent(text, june(19, 12))).toEqual(event)
    expect(parseQuickEvent(text, june(19, 16))).toEqual({ ...event, start: june(26, 15), end: june(26, 15, 30) })
  })

  it.each([
    ["tomorrow at 3:15 AM", june(18, 3, 15), june(18, 3, 45)],
    ["tomorrow at 03:15", june(18, 3, 15), june(18, 3, 45)],
    ["Friday morning at 6", june(19, 6), june(19, 6, 30)],
    ["on Friday at 9", june(19, 9), june(19, 9, 30)],
    ["Friday at 9 PM", june(19, 21), june(19, 21, 30)],
    ["Friday from 3 to 5", june(19, 15), june(19, 17)],
    ["Friday 10am–11:30am", june(19, 10), june(19, 11, 30)],
    ["June 22 at 3pm to June 23 at 10am", june(22, 15), june(23, 10)],
    ["from Friday at 3 to Saturday at 10", june(19, 15), june(20, 10)],
    ["tomorrow at 15:30 for 45 minutes", june(18, 15, 30), june(18, 16, 15)],
    ["Friday at 3 for 2 hours", june(19, 15), june(19, 17)],
    ["Saturday 8pm until midnight", june(20, 20), june(21, 0)],
  ] as const)("keeps the title and reads %s", (when, start, end) => {
    expect(parseQuickEvent(`Band practice ${when}`, now)).toEqual({ title: "Band practice", start, end })
  })

  it.each([
    "", "  ", "Band practice", "3pm", "Friday at 3", "Practice at 3pm", "Practice Friday",
    "Practice tomorrow morning", "Practice February 30 at 3pm", "Practice Friday at 25:99",
    "Practice yesterday at 4pm", "Practice last Friday at 3", "Practice today at 9am",
    "Practice Friday at 3 or 5", "Practice Friday at 3pm or Saturday at 4pm",
    "Practice Friday at 3pm to 3pm", "Practice Friday from 3pm to 2pm",
    "Practice Friday at 3 for 0 minutes", "Practice Friday 3pm-4pm for 2 hours",
    "Practice for 30 minutes", "Practice every Friday at 3", "Practice every other Friday at 3",
    "from Friday at 3pm to Saturday at 9am", "Practice Friday at 3pm to Saturday",
  ])("does not guess a draft for %j", (text) => {
    expect(parseQuickEvent(text, now)).toBeUndefined()
  })
})

describe("ordinary event lines, read on Thursday, December 24, 2026 at 9 in the morning", () => {
  const dec = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
  const now = dec(24, 9)

  it.each([
    // Ranges
    ["Dinner with Priya Saturday 7pm to 9pm at Nopa", "Dinner with Priya", dec(26, 19), dec(26, 21), "Nopa"],
    ["Dinner Saturday from 7 to 9 at Nopa", "Dinner", dec(26, 19), dec(26, 21), "Nopa"],
    ["Dinner Friday between 7 and 9pm", "Dinner", dec(25, 19), dec(25, 21)],
    ["Dinner Dec 26, 7:00 PM – 9:00 PM", "Dinner", dec(26, 19), dec(26, 21)],
    ["Lunch Friday 11am-1", "Lunch", dec(25, 11), dec(25, 13)],
    ["Lunch Friday 11 to 1pm", "Lunch", dec(25, 11), dec(25, 13)],
    ["Lunch 27 Dec 11 to 1pm", "Lunch", dec(27, 11), dec(27, 13)],
    ["Class Mon 6pm to 7:30", "Class", dec(28, 18), dec(28, 19, 30)],
    ["Meeting from 3 to 4 on Friday", "Meeting", dec(25, 15), dec(25, 16)],
    ["Meeting 3-4pm Friday", "Meeting", dec(25, 15), dec(25, 16)],
    ["Dentist Jan 4 2-3pm", "Dentist", dec(35, 14), dec(35, 15)],
    ["Trip Dec 28 3pm to Jan 2 11am", "Trip", dec(28, 15), dec(33, 11)],
    // Places
    ["Meet Friday 5pm at Gate 5", "Meet", dec(25, 17), dec(25, 17, 30), "Gate 5"],
    ["Meet Friday 5 to 7pm at 24 Willie Mays Plaza", "Meet", dec(25, 17), dec(25, 19), "24 Willie Mays Plaza"],
    ["Dentist tomorrow 9am-10am, 450 Sutter St", "Dentist", dec(25, 9), dec(25, 10), "450 Sutter St"],
    ["Dinner Saturday 7pm at Nopa with Priya for 2 hours", "Dinner with Priya", dec(26, 19), dec(26, 21), "Nopa"],
    ["Meet at 8 Main St Friday 5pm", "Meet at 8 Main St", dec(25, 17), dec(25, 17, 30)],
    // Tomorrow, and the day or time said first
    ["Tomorrow lunch with Sam at 1pm", "Lunch with Sam", dec(25, 13), dec(25, 13, 30)],
    ["Saturday 7pm dinner with Priya", "Dinner with Priya", dec(26, 19), dec(26, 19, 30)],
    ["Lunch day after tomorrow at 1", "Lunch", dec(26, 13), dec(26, 13, 30)],
    ["Pick up Sam at 3 Friday", "Pick up Sam", dec(25, 15), dec(25, 15, 30)],
    ["Friday report due Monday 3pm", "Friday report due", dec(28, 15), dec(28, 15, 30)],
    ["Dinner Friday 7", "Dinner", dec(25, 19), dec(25, 19, 30)],
    ["Book club the 5th at 6pm", "Book club", dec(36, 18), dec(36, 18, 30)],
    // Noon, midnight, 24-hour and written times
    ["Lunch tomorrow at noon", "Lunch", dec(25, 12), dec(25, 12, 30)],
    ["Lunch Friday noon to 2", "Lunch", dec(25, 12), dec(25, 14)],
    ["Party Friday 8pm to midnight at Sam's house", "Party", dec(25, 20), dec(26), "Sam's house"],
    ["Party Friday 8pm-12am", "Party", dec(25, 20), dec(26)],
    ["Call Friday 19:00-21:00", "Call", dec(25, 19), dec(25, 21)],
    ["Call Dec 28 19-21", "Call", dec(28, 19), dec(28, 21)],
    ["Meeting Fri 1500", "Meeting", dec(25, 15), dec(25, 15, 30)],
    ["Dentist 2027-01-04 14:30", "Dentist", dec(35, 14, 30), dec(35, 15)],
    ["Dentist Jan 4 2:30p", "Dentist", dec(35, 14, 30), dec(35, 15)],
    ["Dentist Jan 4 @ 2:30pm", "Dentist", dec(35, 14, 30), dec(35, 15)],
    ["Dentist Jan 4 - 3pm", "Dentist", dec(35, 15), dec(35, 15, 30)],
    ["Run Saturday 6 in the morning", "Run", dec(26, 6), dec(26, 6, 30)],
    ["Morning run Saturday at 7", "Morning run", dec(26, 7), dec(26, 7, 30)],
    // Lengths
    ["Review Friday at 3pm for an hour", "Review", dec(25, 15), dec(25, 16)],
    ["Review Friday at 3pm for 1.5 hours", "Review", dec(25, 15), dec(25, 16, 30)],
    ["Class Friday 3 PM for an hour and a half", "Class", dec(25, 15), dec(25, 16, 30)],
    ["Study for 2 hours Friday 3pm", "Study", dec(25, 15), dec(25, 17)],
    ["Vet in 2 hours", "Vet", dec(24, 11), dec(24, 11, 30)],
    // Lengths said without "for", beside the time
    ["Movie night Friday 8pm, 2 hours", "Movie night", dec(25, 20), dec(25, 22)],
    ["Movie night Friday 8pm 2 hours", "Movie night", dec(25, 20), dec(25, 22)],
    ["Movie night Friday 8pm 2h", "Movie night", dec(25, 20), dec(25, 22)],
    ["Movie night Friday 8pm(2h)", "Movie night", dec(25, 20), dec(25, 22)],
    ["Movie night 8pm Friday 2h", "Movie night", dec(25, 20), dec(25, 22)],
    ["Dentist Jan 4 9am 45min", "Dentist", dec(35, 9), dec(35, 9, 45)],
    ["Dentist 9am Jan 4, 45 min", "Dentist", dec(35, 9), dec(35, 9, 45)],
    ["Yoga tomorrow 7pm, 90 minutes", "Yoga", dec(25, 19), dec(25, 20, 30)],
    ["Review Friday 3pm (1 hour)", "Review", dec(25, 15), dec(25, 16)],
    ["Review Friday 3pm - an hour and a half", "Review", dec(25, 15), dec(25, 16, 30)],
    ["Review Friday at 3, 1h30m, with Sam", "Review with Sam", dec(25, 15), dec(25, 16, 30)],
    ["Dinner Friday 8, 2 hours at Nopa", "Dinner", dec(25, 20), dec(25, 22), "Nopa"],
    ["Dinner tonight at 7, 2 hours", "Dinner", dec(24, 19), dec(24, 21)],
    ["Yoga, 90 min, 7pm Friday", "Yoga", dec(25, 19), dec(25, 20, 30)],
    ["Study 2 hours 3pm Friday", "Study", dec(25, 15), dec(25, 17)],
    ["Study, 2 hours, Friday 3pm", "Study", dec(25, 15), dec(25, 17)],
    ["Study (2 hours) Friday 3pm", "Study", dec(25, 15), dec(25, 17)],
    ["Study Friday 3pm 1 hour, 30 minutes", "Study", dec(25, 15), dec(25, 16, 30)],
    ["Study, 1 hour, 30 minutes, Friday 3pm", "Study", dec(25, 15), dec(25, 16, 30)],
    ["Movie 8pm 2 hours next Friday", "Movie", dec(32, 20), dec(32, 22)],
    ["Meeting Friday 3pm-5pm, 2 hours", "Meeting", dec(25, 15), dec(25, 17)],
    ["Lunch Tuesday 1pm 30m", "Lunch", dec(29, 13), dec(29, 13, 30)],
    ["Lunch Tuesday 1pm, 45m at Nopa", "Lunch", dec(29, 13), dec(29, 13, 45), "Nopa"],
    ["Yoga 90m 7pm Friday", "Yoga", dec(25, 19), dec(25, 20, 30)],
    // Written short, it can stand before the day as well
    ["Gym 45m tomorrow 9am", "Gym", dec(25, 9), dec(25, 9, 45)],
    ["Gym tomorrow 9am 45m", "Gym", dec(25, 9), dec(25, 9, 45)],
    ["Lunch 30m on Tuesday at 1pm at Nopa", "Lunch", dec(29, 13), dec(29, 13, 30), "Nopa"],
    ["Review 20m Jan 4 at 9am", "Review", dec(35, 9), dec(35, 9, 20)],
    // Hours and minutes there are one length
    ["Movie 1h 45m tomorrow 7pm", "Movie", dec(25, 19), dec(25, 20, 45)],
    ["Movie 1 hour 45m Saturday 7pm", "Movie", dec(26, 19), dec(26, 20, 45)],
    ["Workshop 1h 30m tomorrow 9am", "Workshop", dec(25, 9), dec(25, 10, 30)],
    ["Workshop 1h, 30m Friday 3pm", "Workshop", dec(25, 15), dec(25, 16, 30)],
    ["Workshop 1h30m Friday 3pm", "Workshop", dec(25, 15), dec(25, 16, 30)],
    ["Workshop 2 hours and 30m Friday 3pm at Nopa", "Workshop", dec(25, 15), dec(25, 17, 30), "Nopa"],
    ["Interview 3 1h 30m Friday 9am", "Interview 3 1h 30m", dec(25, 9), dec(25, 9, 30)],
    ["Lunch 45m Friday 1pm", "Lunch", dec(25, 13), dec(25, 13, 45)],
    ["Freestyle 50m Saturday 9am", "Freestyle 50m", dec(26, 9), dec(26, 9, 30)],
    ["Hurdles 60m Friday 4pm", "Hurdles 60m", dec(25, 16), dec(25, 16, 30)],
    ["Series B 45m Tuesday 3pm", "Series B 45m", dec(29, 15), dec(29, 15, 30)],
    ["Raise 30m Friday 2pm", "Raise 30m", dec(25, 14), dec(25, 14, 30)],
    ["Swim 50m Friday 6am", "Swim 50m", dec(25, 6), dec(25, 6, 30)],
    ["Dive 30m tomorrow 9am", "Dive 30m", dec(25, 9), dec(25, 9, 30)],
    ["Pitch $30m Friday 2pm", "Pitch $30m", dec(25, 14), dec(25, 14, 30)],
    ["Sprint 400m Tuesday 7am", "Sprint 400m", dec(29, 7), dec(29, 7, 30)],
    ["Gym 45m tomorrow 9am-10am", "Gym 45m", dec(25, 9), dec(25, 10)],
    ["Run Tuesday 7am 45 m", "Run", dec(29, 7), dec(29, 7, 45)],
    // One that is as likely how far is part of the title
    ["5m run Tuesday 7am", "5m run", dec(29, 7), dec(29, 7, 30)],
    ["Tuesday 7am 100m sprint", "100m sprint", dec(29, 7), dec(29, 7, 30)],
    ["Swim Friday 6am 50m", "Swim 50m", dec(25, 6), dec(25, 6, 30)],
    ["Dive Friday 9am 30 m", "Dive 30 m", dec(25, 9), dec(25, 9, 30)],
    ["Run 10m 7am Tuesday", "Run 10m", dec(29, 7), dec(29, 7, 30)],
    ["Pitch $30m 2pm Friday", "Pitch $30m", dec(25, 14), dec(25, 14, 30)],
    // A length that runs into another word is part of the title
    ["2 hour hike Saturday 9am", "2 hour hike", dec(26, 9), dec(26, 9, 30)],
    ["24 hour fitness Monday 6am", "24 hour fitness", dec(28, 6), dec(28, 6, 30)],
    ["Saturday 9am 2 hour hike", "2 hour hike", dec(26, 9), dec(26, 9, 30)],
    ["Leave Friday 3pm 2 hours early", "Leave 2 hours early", dec(25, 15), dec(25, 15, 30)],
    ["Medicine every 4 hours Friday 9am", "Medicine every 4 hours", dec(25, 9), dec(25, 9, 30)],
    ["Study 2 hours Friday 3pm", "Study 2 hours", dec(25, 15), dec(25, 15, 30)],
    ["Study 1 hour, 30 minutes Friday 3pm", "Study 1 hour, 30 minutes", dec(25, 15), dec(25, 15, 30)],
    ["Watch 60 Minutes Sunday 7pm", "Watch 60 Minutes", dec(27, 19), dec(27, 19, 30)],
    ["Swim 45 min 6pm-7pm Friday", "Swim 45 min", dec(25, 18), dec(25, 19)],
    ["Watch 48 Hours Friday 8pm", "Watch 48 Hours", dec(25, 20), dec(25, 20, 30)],
    ["Train 30 min 7am Friday for 2 hours", "Train 30 min", dec(25, 7), dec(25, 9)],
    // A number before a day with its own time
    ["Visit Room 12 Monday 3pm", "Visit Room 12", dec(28, 15), dec(28, 15, 30)],
    ["Visit Room 12 Jan 4 3pm", "Visit Room 12", dec(35, 15), dec(35, 15, 30)],
    ["Visit Room 12 next Monday 3pm", "Visit Room 12", dec(28, 15), dec(28, 15, 30)],
    ["Visit Room 12 Monday, Dec 28 3pm", "Visit Room 12", dec(28, 15), dec(28, 15, 30)],
    ["Visit Room 12 Monday 15:00-16:00", "Visit Room 12", dec(28, 15), dec(28, 16)],
    ["Dentist 4 Jan 27 3pm", "Dentist", dec(35, 15), dec(35, 15, 30)],
    ["Dentist 28 Dec 26 3pm", "Dentist", dec(28, 15), dec(28, 15, 30)],
    ["Dentist Mon 4 Jan 27 3pm", "Dentist", dec(35, 15), dec(35, 15, 30)],
    ["Dinner for 12 Dec 31 8pm", "Dinner for 12", dec(31, 20), dec(31, 20, 30)],
    ["Dinner for 12 Dec 27 8pm", "Dinner for 12", dec(27, 20), dec(27, 20, 30)],
    ["Dinner for 12 on Dec 31 at 8pm", "Dinner for 12", dec(31, 20), dec(31, 20, 30)],
    ["Dinner for 12 Friday 7-9pm", "Dinner for 12", dec(25, 19), dec(25, 21)],
    ["Dinner for 12 Friday from 7-9pm", "Dinner for 12", dec(25, 19), dec(25, 21)],
    ["Visit Room 12 Monday at 3pm for 2 hours", "Visit Room 12", dec(28, 15), dec(28, 17)],
    ["Lunch 12 Friday at 5th Avenue Deli", "Lunch", dec(25, 12), dec(25, 12, 30), "5th Avenue Deli"],
    ["Dinner for 12 Friday at 7", "Dinner for 12", dec(25, 19), dec(25, 19, 30)],
    ["Lunch 12 Friday", "Lunch", dec(25, 12), dec(25, 12, 30)],
    // Past midnight and into the new year
    ["Shift Friday 10pm to 2am", "Shift", dec(25, 22), dec(26, 2)],
    ["New Year's Eve party Dec 31 9pm to 1am", "New Year's Eve party", dec(31, 21), dec(32, 1)],
    ["Flight Dec 31 10pm to Jan 1 2am", "Flight", dec(31, 22), dec(32, 2)],
    // Numbers and days that belong to the title
    ["1:1 with Sam Friday 3pm", "1:1 with Sam", dec(25, 15), dec(25, 15, 30)],
    ["Read 1984 Friday 3pm", "Read 1984", dec(25, 15), dec(25, 15, 30)],
    ["Dinner for 4 Friday 7pm", "Dinner for 4", dec(25, 19), dec(25, 19, 30)],
    ["Flight UA 512 Friday 6am", "Flight UA 512", dec(25, 6), dec(25, 6, 30)],
    ["Call the 24 hour vet Friday 3pm", "Call the 24 hour vet", dec(25, 15), dec(25, 15, 30)],
    ["Call May Friday 3pm", "Call May", dec(25, 15), dec(25, 15, 30)],
    ["Movie night Saturday 7:30pm-10pm", "Movie night", dec(26, 19, 30), dec(26, 22)],
    // A 12 that ends an evening is midnight, and one in the middle of the day is noon
    ["Party tonight 10 to 12", "Party", dec(24, 22), dec(25)],
    ["Drinks tonight 8-12", "Drinks", dec(24, 20), dec(25)],
    ["Party 9 to 12 tonight", "Party", dec(24, 21), dec(25)],
    ["Party Friday 9pm to 12", "Party", dec(25, 21), dec(26)],
    ["Party Friday 8-12", "Party", dec(25, 20), dec(26)],
    ["Party Dec 31 9 to 12", "Party", dec(31, 21), dec(32)],
    ["Party tonight at 12", "Party", dec(25), dec(25, 0, 30)],
    ["Party Friday night at 12", "Party", dec(26), dec(26, 0, 30)],
    ["Lunch Friday at 12", "Lunch", dec(25, 12), dec(25, 12, 30)],
    ["Meeting Friday 10 to 12", "Meeting", dec(25, 10), dec(25, 12)],
    // The part of the day settles the hour, wherever he says it
    ["Flight at 4 tomorrow morning", "Flight", dec(25, 4), dec(25, 4, 30)],
    ["Airport 4:30 Friday morning", "Airport", dec(25, 4, 30), dec(25, 5)],
    ["Call at 1:30 tomorrow morning", "Call", dec(25, 1, 30), dec(25, 2)],
    ["Gym at 6 tomorrow morning", "Gym", dec(25, 6), dec(25, 6, 30)],
    ["Book club Friday at 7 at night", "Book club", dec(25, 19), dec(25, 19, 30)],
    ["Party Friday night at 1", "Party", dec(26, 1), dec(26, 1, 30)],
    ["Party tomorrow night at 2", "Party", dec(26, 2), dec(26, 2, 30)],
    // A part of the day inside a name says nothing about the time
    ["Coffee at Morning Star Cafe Friday at 3", "Coffee at Morning Star Cafe", dec(25, 15), dec(25, 15, 30)],
    ["Lunch at Night Market Friday at 1", "Lunch at Night Market", dec(25, 13), dec(25, 13, 30)],
    ["Friday night leftovers Saturday at 1", "Friday night leftovers", dec(26, 13), dec(26, 13, 30)],
    ["Saturday Night Live Saturday 11:30pm", "Saturday Night Live", dec(26, 23, 30), dec(27)],
    ["Dinner tonight at 7 in the evening", "Dinner", dec(24, 19), dec(24, 19, 30)],
    ["Flight tonight 3am", "Flight", dec(25, 3), dec(25, 3, 30)],
    // Parties and films at midday, and planning one in the morning
    ["Birthday party Saturday 12-3", "Birthday party", dec(26, 12), dec(26, 15)],
    ["Office party tomorrow 12:30", "Office party", dec(25, 12, 30), dec(25, 13)],
    ["Movie Saturday 12:15", "Movie", dec(26, 12, 15), dec(26, 12, 45)],
    ["Birthday party Saturday 11-1", "Birthday party", dec(26, 11), dec(26, 13)],
    ["Party planning Monday 10", "Party planning", dec(28, 10), dec(28, 10, 30)],
    // Ranges said before the day, or up to noon
    ["Meeting 9-10 tomorrow", "Meeting", dec(25, 9), dec(25, 10)],
    ["Meeting 9 to 10:30 on Friday", "Meeting", dec(25, 9), dec(25, 10, 30)],
    ["1-1 tomorrow at 3", "1-1", dec(25, 15), dec(25, 15, 30)],
    ["Kids 5-7 Friday at 3pm", "Kids 5-7", dec(25, 15), dec(25, 15, 30)],
    ["Meeting Friday 9am to noon", "Meeting", dec(25, 9), dec(25, 12)],
    ["Read The Daily Friday 4pm", "Read The Daily", dec(25, 16), dec(25, 16, 30)],
    // Lengths said in halves, run together or in words, and four-digit ranges
    ["Meeting in an hour and a half", "Meeting", dec(24, 10, 30), dec(24, 11)],
    ["Meeting in 2 hours and 30 minutes", "Meeting", dec(24, 11, 30), dec(24, 12)],
    ["Review Friday at 3pm for 2 1/2 hours", "Review", dec(25, 15), dec(25, 17, 30)],
    ["Review Friday at 3pm for 1h30", "Review", dec(25, 15), dec(25, 16, 30)],
    ["Call Friday at 3pm for fifteen minutes", "Call", dec(25, 15), dec(25, 15, 15)],
    ["Meeting Monday 1400-1500", "Meeting", dec(28, 14), dec(28, 15)],
    // A place that sounds like a time zone
    ["Walk Friday 3pm Central Park", "Walk Central Park", dec(25, 15), dec(25, 15, 30)],
    ["Meet Friday 3pm central library", "Meet central library", dec(25, 15), dec(25, 15, 30)],
    ["Friday 3pm family time", "Family time", dec(25, 15), dec(25, 15, 30)],
    ["Physio Monday 9am, 6 weeks", "Physio 6 weeks", dec(28, 9), dec(28, 9, 30)],
  ] as [string, string, number, number, string?][])("reads %j", (line, title, start, end, place) => {
    expect(parseQuickEvent(line, now)).toEqual({ title, start, end, ...(place && { place }) })
  })

  it.each([
    ["Vacation Dec 28 to Jan 2", "Vacation", 28, 33],
    ["Holiday from 28th December until 2nd January", "Holiday", 28, 33],
    ["Conference Jan 5-7", "Conference", 36, 38],
    ["Conference 1/5 to 1/7", "Conference", 36, 38],
    ["Trip Mon-Wed", "Trip", 28, 30],
    ["Trip Monday through Wednesday", "Trip", 28, 30],
    ["Trip Friday for 3 days", "Trip", 25, 27],
    ["Trip Saturday 9am, 2 days", "Trip", 26, 27],
    ["Trip Saturday 9am for 2 days", "Trip", 26, 27],
    ["Trip Saturday, 2 days", "Trip", 26, 27],
    ["Trip Saturday (two days)", "Trip", 26, 27],
    ["Offsite Friday all day", "Offsite", 25, 25],
    ["Offsite all day Friday", "Offsite", 25, 25],
    ["PTO Friday", "PTO", 25, 25],
    ["Mom's birthday May 3", "Mom's birthday", 154, 154],
    ["School closed January 12", "School closed", 43, 43],
  ])("reads %j as whole days, ending the midnight after the last", (line, title, first, last) => {
    expect(parseQuickEvent(line, now)).toEqual({ title, start: dec(first), end: dec(last + 1), all_day: true })
  })

  it.each<[string, Missing[], Partial<QuickLine>]>([
    ["Party tonight", ["time"], { title: "Party", day: dec(24) }],
    ["Party Friday midnight", ["time"], { title: "Party", day: dec(25) }],
    ["Practice Friday 3pm or 5pm", ["time"], { title: "Practice", day: dec(25) }],
    ["Practice Friday at 25:99", ["time"], { title: "Practice", day: dec(25) }],
    ["Drinks Fri 6ish", ["time"], { title: "Drinks", day: dec(25) }],
    ["Meet Friday 5pm at 8", ["time"], { title: "Meet", day: dec(25) }],
    ["Dentist Friday at 3 PST", ["time"], { title: "Dentist", day: dec(25) }],
    ["Conference Jan 5 to 7 at 9am", ["time", "end"], { title: "Conference", day: dec(36) }],
    ["Hike Saturday 2 day trail", ["time"], { title: "Hike 2 day trail", day: dec(26) }],
    ["Trip 9am, 2 days", ["day"], { title: "Trip", time: 540, all_day: true, days: 2 }],
    ["Trip today 8am for 2 days", ["day"], { title: "Trip", time: 480, all_day: true, days: 2 }],
    ["Trip Saturday night, 2 days", ["time"], { title: "Trip", day: dec(26), all_day: true, days: 2 }],
    ["Physio Monday 9am for 6 weeks", ["end"], { title: "Physio", day: dec(28), time: 540 }],
    ["Standup every Monday 9am, 2 weeks", ["repeat"], { title: "Standup 2 weeks", day: dec(28), time: 540 }],
    ["Dinner at 7", ["day"], { title: "Dinner", time: 1140 }],
    ["Practice February 30 at 3pm", ["day"], { title: "Practice", time: 900 }],
    ["Lunch Friday Dec 26 1pm", ["day"], { title: "Lunch", time: 780 }],
    ["Dentist Dec 20 3pm", ["day"], { title: "Dentist", time: 900 }],
    ["Camping this weekend", ["day", "time"], { title: "Camping" }],
    ["Call next week", ["day", "time"], { title: "Call" }],
    ["Christmas", ["day", "time"], { title: "Christmas" }],
    ["Shift Friday 9pm to 5pm", ["end"], { title: "Shift", day: dec(25), time: 1260 }],
    ["Trip Jan 5 to Jan 3", ["end"], { title: "Trip", day: dec(36) }],
    ["Practice every Friday at 3", ["repeat"], { title: "Practice", day: dec(25), time: 900 }],
    ["Friday 3pm", ["title"], { title: "", day: dec(25), time: 900 }],
    ["Meeting 2pm to 4pm", ["day"], { title: "Meeting", time: 840, minutes: 120 }],
    ["Dentist Dec 20 3pm for 2 hours", ["day"], { title: "Dentist", time: 900, minutes: 120 }],
    ["8pm, 2 hours", ["title", "day"], { title: "", time: 1200, minutes: 120 }],
    ["Meeting Friday 3pm-5pm, 1 hour", ["end"], { title: "Meeting", day: dec(25), time: 900 }],
    ["Dentist Dec 28 Tuesday 3pm", ["day", "time"], { title: "Dentist" }],
    ["Dentist 4 Jan 12 noon", ["day"], { title: "Dentist", time: 720 }],
    ["School closed Dec 20", ["day", "time"], { title: "School closed" }],
    ["Office closed until January 4", ["time"], { title: "Office closed", day: dec(35) }],
    ["Lunch 12 Friday at 5 Guys", ["time"], { title: "Lunch Guys", day: dec(25) }],
    ["Gym 6am 1 hour every Monday", ["repeat"], { title: "Gym", day: dec(28), time: 360, minutes: 60 }],
    ["Closed door meeting January 12", ["time"], { title: "Closed door meeting", day: dec(43) }],
    ["Lunch Friday 12 or 1 for 2 hours", ["time"], { title: "Lunch", day: dec(25), minutes: 120 }],
    ["Review Friday at 3pm for a few hours", ["end"], { title: "Review", day: dec(25), time: 900 }],
    ["Flight Monday 8 to Tuesday 7", ["end"], { title: "Flight", day: dec(28), time: 480 }],
    ["Class Mon-Fri at 9", ["time", "end"], { title: "Class", day: dec(28) }],
    ["Trip Friday to Monday 5pm", ["time", "end"], { title: "Trip", day: dec(25) }],
    ["Trip Dec 28 to Jan 2 9am", ["time", "end"], { title: "Trip", day: dec(28) }],
    ["Call Friday 3pm Eastern", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm London time", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm, Eastern", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm UK time", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm Boston time", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm India time", ["time"], { title: "Call", day: dec(25) }],
    ["Call Friday 3pm NYC time", ["time"], { title: "Call", day: dec(25) }],
    ["Shopping tonight 4 to 6", ["time"], { title: "Shopping", day: dec(24), minutes: 120 }],
    ["Call tonight at 4", ["time"], { title: "Call", day: dec(24) }],
    ["Friday night dinner at 4", ["time"], { title: "Dinner", day: dec(25) }],
    ["Busy until 3pm Friday", ["time"], { title: "Busy", day: dec(25) }],
    ["Standup daily at 9am", ["repeat", "day"], { title: "Standup", time: 540 }],
    ["Weekly sync Friday 3pm", ["repeat"], { title: "Weekly sync", day: dec(25), time: 900 }],
    ["Rent Friday 9am monthly", ["repeat"], { title: "Rent", day: dec(25), time: 540 }],
  ])("keeps what %j says and asks only for the rest", (line, missing, kept) => {
    const read = readQuickEvent(line, now)
    expect(read).toMatchObject(kept)
    expect(read.missing).toEqual(missing)
    expect([read.start, read.end, parseQuickEvent(line, now)].slice(missing[0] === "title" || missing[0] === "repeat" ? 2 : 0).every((one) => one === undefined)).toBe(true)
  })

  it("says when an hour could be morning or evening", () => {
    expect(readQuickEvent("Gym Friday at 6", now)).toMatchObject({ time: 1080, either: true, missing: [] })
    expect(readQuickEvent("Birthday party Saturday 11-1", now)).toMatchObject({ time: 660, either: true })
    for (const line of ["Gym Friday at 6pm", "Dinner Friday at 8", "Breakfast Friday at 7", "Gym Friday 18:00"]) expect(readQuickEvent(line, now).either).toBeUndefined()
  })

  it("says a length the way he would", () => {
    expect([15, 60, 90, 480, 1440, 7080].map(lengthSaid)).toEqual(["15 min", "1 hr", "1 hr 30 min", "8 hr", "1 day", "4 days 22 hr"])
  })
})
