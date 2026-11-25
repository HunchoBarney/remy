import assert from "node:assert/strict";
import { test } from "node:test";
import { homePlace, shape, steps, Weather, WEATHER, weatherCode, weatherNote, WEATHER_TTL_MS } from "../src/weather.ts";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 25, 18);
const OAKLAND = { city: "Oakland", country: "US", lat: 37.8044, lon: -122.2712, tz: "America/Los_Angeles", source: "set" as const };

/** MET's complete JSON: hourly steps for two days, then six-hourly ones. */
function met(start = NOW) {
  const timeseries = [];
  for (let n = 0; n < 48; n++) {
    timeseries.push({ time: new Date(start + n * HOUR).toISOString(), data: {
      instant: { details: { air_temperature: 10 + (n % 24) / 2, relative_humidity: 60, wind_speed: 5 } },
      next_1_hours: { summary: { symbol_code: n === 0 ? "partlycloudy_day" : "lightrain" }, details: { precipitation_amount: n === 0 ? 0 : 0.5, probability_of_precipitation: n } },
      next_6_hours: { summary: { symbol_code: "rain" }, details: { air_temperature_max: 30, air_temperature_min: 1, precipitation_amount: 3, probability_of_precipitation: 40 } },
    } });
  }
  for (let n = 48; n < 9 * 24; n += 6) {
    timeseries.push({ time: new Date(start + n * HOUR).toISOString(), data: {
      instant: { details: { air_temperature: 12 } },
      next_6_hours: { summary: { symbol_code: "heavysnowshowersandthunder_night" }, details: { air_temperature_max: 14, air_temperature_min: 8, precipitation_amount: 2.54 } },
    } });
  }
  timeseries.push({ time: "nonsense", data: {} });
  return { properties: { timeseries } };
}

test("MET's symbols become WMO codes and plain words, whatever the time of day", () => {
  assert.deepEqual(weatherCode("partlycloudy_night"), [2, "Partly cloudy"]);
  assert.deepEqual(weatherCode("heavyrainshowersandthunder_day"), [95, "Thunderstorms"]);
  assert.deepEqual(weatherCode("lightsnow"), [71, "Light snow"]);
  assert.deepEqual(weatherCode(undefined), [3, "Cloudy"]);
});

test("a forecast has now, today, twelve hours and seven days, in the place's units", () => {
  const forecast = shape(steps(met()), OAKLAND, NOW, "America/Los_Angeles")!;
  assert.equal(forecast.units, "f");
  assert.deepEqual(forecast.place, { city: "Oakland", source: "set" });
  assert.deepEqual({ ...forecast.now }, { temp: 50, feels: 41, code: 2, text: "Partly cloudy", wind: 11, humidity: 60 });
  assert.equal(forecast.hours.length, 12);
  assert.deepEqual(forecast.hours[1], { at: NOW + HOUR, temp: 51, code: 61, rain: 0.02, rain_chance: 1 });
  assert.equal(forecast.days.length, 7);
  assert.deepEqual(forecast.days[0], { date: "2026-11-25", high: 62, low: 50, code: 63, text: "Rain", rain: 0.26, rain_chance: 40 });
  assert.deepEqual(forecast.days[4], { date: "2026-11-29", high: 57, low: 46, code: 95, text: "Thunderstorms", rain: 0.4 });
  assert.ok(forecast.today.sunrise! < forecast.today.sunset!);
  assert.deepEqual(forecast.credit, { name: "MET Norway", url: "https://www.met.no/en" });
  const paris = shape(steps(met()), { ...OAKLAND, city: "Paris", country: "FR", lat: 48.85, lon: 2.35, tz: "Europe/Paris" }, NOW, "Europe/Paris")!;
  assert.deepEqual([paris.units, paris.now.temp, paris.now.wind], ["c", 10, 18]);
});

test("a six-hour extreme that runs past local midnight stays out of that day's high and low", () => {
  const six = (at: number, temp: number, max: number, min: number) => ({ at, temp, humidity: 50, wind: 1, symbol6: "cloudy", amount6: 0, max6: max, min6: min });
  const day = Date.UTC(2026, 10, 28, 0);
  const series = [six(day, 10, 12, 8), six(day + 6 * HOUR, 11, 13, 9), six(day + 12 * HOUR, 12, 14, 10), six(day + 18 * HOUR, 9, 30, -5)];
  const forecast = shape(series, { ...OAKLAND, country: "FR", tz: "Europe/Paris" }, day, "Europe/Paris")!;
  assert.deepEqual([forecast.days[0].date, forecast.days[0].high, forecast.days[0].low], ["2026-11-28", 14, 8]);
});

test("one forecast per home for fifteen minutes; MET is asked again only once its copy expires, with If-Modified-Since", async () => {
  let now = NOW;
  const stored = new Map<string, unknown>();
  const storage = { get: async (key: string) => structuredClone(stored.get(key)) as any, put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); } };
  const asked: { url: string; headers: Record<string, string> }[] = [];
  let status = 200;
  const fetcher = async (url: string, init: RequestInit) => {
    asked.push({ url, headers: init.headers as Record<string, string> });
    const headers = { expires: new Date(now + 2 * HOUR).toUTCString(), "last-modified": "Wed, 25 Nov 2026 17:00:00 GMT" };
    return status === 304 ? new Response(null, { status, headers }) : Response.json(met(), { headers });
  };
  const weather = new Weather(storage, fetcher, () => now);
  const [first, second] = await Promise.all([weather.get(OAKLAND, "America/Los_Angeles"), weather.get(OAKLAND, "America/Los_Angeles")]);
  assert.equal(first.fresh, true);
  assert.equal(second.forecast, first.forecast);
  assert.deepEqual(asked, [{ url: "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=37.80&lon=-122.27", headers: { "user-agent": "Remy/1.0 github.com/HunchoBarney/remy" } }]);
  now += WEATHER_TTL_MS - 1;
  assert.equal((await weather.get(OAKLAND, "America/Los_Angeles")).fresh, false);
  now += 2;
  const later = await weather.get(OAKLAND, "America/Los_Angeles");
  assert.equal(later.fresh, true);
  assert.equal(later.forecast!.at, now);
  assert.equal(asked.length, 1);
  now = NOW + 2 * HOUR;
  status = 304;
  assert.equal((await new Weather(storage, fetcher, () => now).get(OAKLAND, "America/Los_Angeles")).forecast!.at, now);
  assert.equal(asked.length, 2);
  assert.equal(asked[1].headers["if-modified-since"], "Wed, 25 Nov 2026 17:00:00 GMT");
  let tries = 0;
  const down = new Weather({ get: async () => undefined, put: async () => {} }, async () => { tries++; throw new TypeError("offline"); }, () => now);
  assert.deepEqual(await down.get(OAKLAND, "America/Los_Angeles"), { forecast: undefined, fresh: false });
  await down.get(OAKLAND, "America/Los_Angeles");
  assert.equal(tries, 1);
  now += 5 * 60 * 1000;
  await down.get(OAKLAND, "America/Los_Angeles");
  assert.equal(tries, 2);
  assert.deepEqual(await down.get(undefined, "America/Los_Angeles"), { fresh: false });
});

test("the place is the one the person set, else the IP guess, never promoted", async () => {
  const stored = new Map<string, unknown>([["place", { city: "San Francisco", country: "US", lat: 37.77, lon: -122.42 }]]);
  const storage = { get: async (key: string) => stored.get(key) as any, put: async () => {} };
  assert.equal((await homePlace(storage))!.source, "ip");
  stored.set("placeSet", OAKLAND);
  assert.deepEqual(await homePlace(storage), OAKLAND);
});

test("weather questions get the forecast as a note to answer from; others don't", () => {
  for (const text of ["What's the weather tomorrow?", "will it rain today", "do I need a jacket", "how cold is it"]) assert.ok(WEATHER.test(text), text);
  for (const text of ["play some jazz", "text Sam I'm late", "close this window", "open Windows settings", "open the forecast spreadsheet please".replace("forecast", "budget")]) assert.ok(!WEATHER.test(text), text);
  const note = weatherNote(shape(steps(met()), OAKLAND, NOW, "America/Los_Angeles")!, "America/Los_Angeles");
  assert.match(note, /^Weather where the person is \(Oakland\), from MET Norway as of 10:00 AM:/);
  assert.match(note, /\nNow: partly cloudy, 50°F, feels like 41°F, wind 11 mph, humidity 60%; sunrise \d+:\d\d AM, sunset \d+:\d\d PM\./);
  assert.match(note, /\nTomorrow \(2026-11-26\): rain, high 71°F, low 50°F, 0\.47 in of rain, 40% chance\./);
  assert.match(note, /\nSunday \(2026-11-29\): thunderstorms, high 57°F, low 46°F, 0\.4 in of rain\.\n/);
  assert.match(note, /\nNext hours: 10 AM 50°F, 1 PM 53°F \(0\.02 in of rain, 3% chance\),/);
  assert.match(note, /without web_search/);
  const guess = weatherNote({ ...shape(steps(met()), OAKLAND, NOW, "America/Los_Angeles")!, place: { city: "Oakland", source: "ip" } }, "America/Los_Angeles");
  assert.match(guess, /\(Oakland, a guess from their internet connection\)/);
});
