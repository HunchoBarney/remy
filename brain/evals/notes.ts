import { clock } from "../src/agent.ts";
import { locationNote } from "../src/location.ts";
import { shape, weatherNote } from "../src/weather.ts";
import type { Case } from "./cases.ts";
import { TZ } from "./world.ts";

export function evalNotes(now: number, local?: Case["localWeather"]) {
  const timeZone = local?.place.tz ?? TZ;
  const notes = ["Open apps on the Mac: Finder, Safari, Slack, Spotify, Messages, Mail, Calendar, Notes."];
  if (local) {
    notes.push(locationNote(local.place));
    const forecast = shape([0, 1, 2].map((day) => ({
      at: now + day * 86_400_000, temp: day === 1 ? local.tomorrow : 12, humidity: 40, wind: 0, symbol1: "clearsky_day",
    })), local.place, now, timeZone);
    if (forecast) notes.push(weatherNote(forecast, timeZone));
  }
  notes.push(clock(new Date(now), timeZone));
  return { notes: notes.join("\n\n"), timeZone };
}
