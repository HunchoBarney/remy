import SunCalc from "suncalc";
import { fields } from "./json-fields.ts";

/**
 * The home's forecast, from MET Norway's Locationforecast (free for commercial use with credit; it asks for
 * a User-Agent that says who we are, and for each upstream forecast to be fetched again only once it expires).
 * The brain is the only place that knows the source, so moving to WeatherKit never changes the shape.
 */
const MET = "https://api.met.no/weatherapi/locationforecast/2.0/complete";
const USER_AGENT = "Remy/1.0 github.com/HunchoBarney/remy";
/** How long one computed forecast is reused, for the window and voice alike. */
export const WEATHER_TTL_MS = 15 * 60 * 1000;
/** At least this long between upstream fetches for one place, whatever MET's Expires says. */
const REFETCH_MS = 30 * 60 * 1000;
/** After a failed fetch, how long before MET is asked again. */
const RETRY_MS = 5 * 60 * 1000;
const HOURS = 12;
const DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

export interface Place { city: string; region?: string; country: string; lat: number; lon: number; tz?: string; source: "set" | "mac" | "ip" }

export interface Forecast {
  place: { city: string; source: "set" | "mac" | "ip" };
  at: number;
  units: "c" | "f";
  now: { temp: number; feels: number; code: number; text: string; wind: number; humidity: number };
  /** `rain` is the expected amount, in inches with units "f" and mm with "c"; `rain_chance` only where the source gives one. */
  today: { high: number; low: number; rain: number; rain_chance?: number; sunrise?: number; sunset?: number };
  hours: { at: number; temp: number; code: number; rain: number; rain_chance?: number }[];
  days: { date: string; high: number; low: number; code: number; text: string; rain: number; rain_chance?: number }[];
  credit: { name: string; url: string };
}

/** One step of MET's timeseries, as kept: Celsius, m/s, percent. */
export interface Step {
  at: number; temp: number; feels?: number; humidity: number; wind: number;
  symbol1?: string; amount1?: number; rain1?: number; symbol6?: string; amount6?: number; rain6?: number; max6?: number; min6?: number;
}

interface Kept { key: string; fetched: number; expires: number; modified?: string; steps: Step[] }

interface Storage { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }

/** The Home widget's pinned city, then its connected device's location or the legacy IP guess. */
export async function homePlace(storage: Storage, mac?: Place, ip?: Place): Promise<Place | undefined> {
  const set = await storage.get<Place>("placeSet");
  if (set) return { ...set, source: "set" };
  if (mac) return { ...mac, source: "mac" };
  if (ip) return { ...ip, source: "ip" };
  const guess = (await storage.get<Place>("placeIp")) ?? (await storage.get<Place>("place"));
  return guess && Number.isFinite(guess.lat) && Number.isFinite(guess.lon) ? { ...guess, source: "ip" } : undefined;
}

/** MET's symbols, without their time of day, as WMO weather codes and plain words. */
const SYMBOLS: Record<string, [number, string]> = {
  clearsky: [0, "Clear"], fair: [1, "Mostly clear"], partlycloudy: [2, "Partly cloudy"], cloudy: [3, "Cloudy"], fog: [45, "Fog"],
  lightrain: [61, "Light rain"], rain: [63, "Rain"], heavyrain: [65, "Heavy rain"],
  lightrainshowers: [80, "Light showers"], rainshowers: [81, "Showers"], heavyrainshowers: [82, "Heavy showers"],
  lightsleet: [66, "Light sleet"], sleet: [67, "Sleet"], heavysleet: [67, "Heavy sleet"],
  lightsleetshowers: [66, "Light sleet showers"], sleetshowers: [67, "Sleet showers"], heavysleetshowers: [67, "Heavy sleet showers"],
  lightsnow: [71, "Light snow"], snow: [73, "Snow"], heavysnow: [75, "Heavy snow"],
  lightsnowshowers: [85, "Light snow showers"], snowshowers: [85, "Snow showers"], heavysnowshowers: [86, "Heavy snow showers"],
};

export function weatherCode(symbol: string | undefined): [number, string] {
  const name = String(symbol ?? "").replace(/_(day|night|polartwilight)$/, "");
  if (name.includes("thunder")) return [95, "Thunderstorms"];
  return SYMBOLS[name] ?? [3, "Cloudy"];
}

/** Fahrenheit where people read it: the US and its territories, Liberia, Myanmar and a few others. */
const FAHRENHEIT = new Set(["US", "PR", "GU", "VI", "AS", "MP", "LR", "MM", "BS", "BZ", "KY", "PW", "FM", "MH"]);

/** Apparent temperature (Australian BoM, without sun), from °C, % humidity and m/s wind. */
const feels = (temp: number, humidity: number, wind: number) =>
  temp + 0.33 * (humidity / 100) * 6.105 * Math.exp((17.27 * temp) / (237.7 + temp)) - 0.7 * wind - 4;

/** The largest chance among `steps`, when any of them has one. */
const chance = (values: (number | undefined)[]) => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? { rain_chance: Math.round(Math.max(...known)) } : {};
};

/** A forecast for `now` from MET's steps, in the place's units and time zone. */
export function shape(steps: Step[], place: Place, now: number, timeZone: string): Forecast | undefined {
  const units = FAHRENHEIT.has(place.country.toUpperCase()) ? "f" : "c";
  const deg = (c: number) => Math.round(units === "f" ? c * 9 / 5 + 32 : c);
  const speed = (ms: number) => Math.round(units === "f" ? ms * 2.23694 : ms * 3.6);
  const rain = (mm: number) => (units === "f" ? Math.round(mm / 25.4 * 100) / 100 : Math.round(mm * 10) / 10);
  const ahead = steps.filter((step) => step.at > now - 60 * 60 * 1000);
  const current = ahead[0];
  if (!current) return undefined;
  const [code, text] = weatherCode(current.symbol1 ?? current.symbol6);
  const dates = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const hours = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
  const days = new Map<string, (Step & { hour: number; within: boolean })[]>();
  for (const step of ahead) {
    const date = dates.format(step.at);
    const within = step.symbol1 === undefined && dates.format(step.at + 6 * 60 * 60 * 1000 - 1) === date;
    days.set(date, [...(days.get(date) ?? []), { ...step, hour: Number(hours.format(step.at)), within }]);
  }
  const daily = [...days.entries()].slice(0, DAYS).map(([date, day]) => {
    const highs = day.flatMap((step) => [step.temp, ...(step.within && step.max6 !== undefined ? [step.max6] : [])]);
    const lows = day.flatMap((step) => [step.temp, ...(step.within && step.min6 !== undefined ? [step.min6] : [])]);
    const midday = day.reduce((best, step) => (Math.abs(step.hour - 12) < Math.abs(best.hour - 12) ? step : best));
    const [dayCode, dayText] = weatherCode(midday.symbol6 ?? midday.symbol1);
    const amount = day.reduce((sum, step) => sum + (step.symbol1 !== undefined ? step.amount1 ?? 0 : step.amount6 ?? 0), 0);
    return { date, high: deg(Math.max(...highs)), low: deg(Math.min(...lows)), code: dayCode, text: dayText, rain: rain(amount),
      ...chance(day.map((step) => step.rain6 ?? step.rain1)) };
  });
  const sun = SunCalc.getTimes(new Date(now), place.lat, place.lon);
  const today = daily[0];
  return {
    place: { city: place.city, source: place.source },
    at: now,
    units,
    now: { temp: deg(current.temp), feels: deg(current.feels ?? feels(current.temp, current.humidity, current.wind)), code, text, wind: speed(current.wind), humidity: Math.round(current.humidity) },
    today: { high: today.high, low: today.low, rain: today.rain, ...(today.rain_chance === undefined ? {} : { rain_chance: today.rain_chance }),
      ...(Number.isFinite(sun.sunrise.getTime()) ? { sunrise: sun.sunrise.getTime() } : {}), ...(Number.isFinite(sun.sunset.getTime()) ? { sunset: sun.sunset.getTime() } : {}) },
    hours: ahead.filter((step) => step.symbol1 !== undefined).slice(0, HOURS)
      .map((step) => ({ at: step.at, temp: deg(step.temp), code: weatherCode(step.symbol1)[0], rain: rain(step.amount1 ?? 0), ...chance([step.rain1]) })),
    days: daily,
    credit: { name: "MET Norway", url: "https://www.met.no/en" },
  };
}

/** MET's JSON as steps. */
export function steps(data: unknown): Step[] {
  const series = fields(fields(data).properties).timeseries;
  if (!Array.isArray(series)) return [];
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  return series.flatMap((value: unknown): Step[] => {
    const entry = fields(value);
    const at = Date.parse(String(entry.time));
    const reading = fields(entry.data);
    const instant = fields(fields(reading.instant).details);
    const { air_temperature: temp, relative_humidity: humidity, wind_speed: wind } = instant;
    if (!Number.isFinite(at) || !finite(temp)) return [];
    const one = fields(reading.next_1_hours), six = fields(reading.next_6_hours);
    const hour = fields(one.details), period = fields(six.details);
    const symbol1 = fields(one.summary).symbol_code, symbol6 = fields(six.summary).symbol_code;
    const step: Step = { at, temp, humidity: finite(humidity) ? humidity : 50, wind: finite(wind) ? wind : 0 };
    if (finite(instant.apparent_air_temperature)) step.feels = instant.apparent_air_temperature;
    if (finite(hour.precipitation_amount)) step.amount1 = hour.precipitation_amount;
    if (finite(period.precipitation_amount)) step.amount6 = period.precipitation_amount;
    if (symbol1) step.symbol1 = String(symbol1);
    if (finite(hour.probability_of_precipitation)) step.rain1 = hour.probability_of_precipitation;
    if (symbol6) step.symbol6 = String(symbol6);
    if (finite(period.probability_of_precipitation)) step.rain6 = period.probability_of_precipitation;
    if (finite(period.air_temperature_max)) step.max6 = period.air_temperature_max;
    if (finite(period.air_temperature_min)) step.min6 = period.air_temperature_min;
    return [step];
  });
}

/** The forecast one home shares between its window and its voice answers. */
export class Weather {
  private latest?: { key: string; forecast: Forecast };
  private running?: { key: string; forecast: Promise<Forecast | undefined> };
  private automatic?: Kept;
  private failed?: { key: string; at: number };

  constructor(
    private readonly storage: Storage,
    private readonly fetcher: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  /** The forecast for `place`, reused for WEATHER_TTL_MS; fresh says whether this call computed it, so only one caller pushes a new one. */
  async get(place: Place | undefined, timeZone: string): Promise<{ forecast?: Forecast; fresh: boolean }> {
    if (!place) return { fresh: false };
    const key = [place.lat.toFixed(2), place.lon.toFixed(2), place.source, place.city, place.country, place.tz ?? timeZone].join(",");
    const latest = this.latest;
    if (latest?.key === key && this.now() - latest.forecast.at < WEATHER_TTL_MS) return { forecast: latest.forecast, fresh: false };
    const starts = this.running?.key !== key;
    let running = this.running;
    if (!running || starts) {
      const started = { key, forecast: this.compute(place, timeZone, key).finally(() => { if (this.running === started) this.running = undefined; }) };
      this.running = running = started;
    }
    const forecast = await running.forecast;
    return { forecast, fresh: starts && Boolean(forecast) };
  }

  private async compute(place: Place, timeZone: string, latestKey: string): Promise<Forecast | undefined> {
    const lat = place.lat.toFixed(2);
    const lon = place.lon.toFixed(2);
    const key = lat + "," + lon;
    const pinned = place.source === "set";
    let kept = pinned ? await this.storage.get<Kept>("weather") : this.automatic;
    if (kept?.key !== key) kept = undefined;
    const now = this.now();
    const due = !kept || (now >= kept.expires && now - kept.fetched >= REFETCH_MS);
    if (due && (this.failed?.key !== key || now - this.failed.at >= RETRY_MS)) {
      const started = Date.now();
      try {
        const response = await this.fetcher(MET + "?lat=" + lat + "&lon=" + lon, {
          headers: { "user-agent": USER_AGENT, ...(kept?.modified ? { "if-modified-since": kept.modified } : {}) },
          signal: AbortSignal.timeout(3000),
        });
        const expires = Date.parse(response.headers.get("expires") ?? "") || now + REFETCH_MS;
        if (response.status === 304 && kept) kept = { ...kept, fetched: now, expires };
        else if (response.ok) {
          const fetched = steps(await response.json());
          if (fetched.length) kept = { key, fetched: now, expires, modified: response.headers.get("last-modified") ?? undefined, steps: fetched };
        }
        this.failed = kept?.fetched === now ? undefined : { key, at: now };
        console.log(JSON.stringify({ event: "weather_fetched", status: response.status, ms: Date.now() - started }));
      } catch (error) {
        this.failed = { key, at: now };
        console.error(JSON.stringify({ event: "weather_failed", error: error instanceof Error ? error.name : "error", ms: Date.now() - started }));
      }
      if (kept) {
        if (pinned) await this.storage.put("weather", kept);
        else this.automatic = kept;
      }
    }
    const forecast = kept ? shape(kept.steps, place, now, place.tz ?? timeZone) : undefined;
    if (forecast) this.latest = { key: latestKey, forecast };
    return forecast;
  }
}

/** The forecast as a note the model answers a spoken weather question from, in one call. */
export function weatherNote(forecast: Forecast, timeZone: string, guide = true): string {
  const unit = forecast.units === "f" ? "°F" : "°C";
  const wind = forecast.units === "f" ? "mph" : "km/h";
  const wet = (when: { rain: number; rain_chance?: number }) => (when.rain > 0 ? when.rain + (forecast.units === "f" ? " in" : " mm") + " of rain" : "no rain expected")
    + (when.rain_chance === undefined ? "" : ", " + when.rain_chance + "% chance");
  const weekdays = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" });
  const weekday = (date: string) => weekdays.format(Date.parse(date + "T12:00:00Z"));
  const dates = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const today = dates.format(forecast.at);
  const tomorrow = dates.format(forecast.at + DAY);
  const hour = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric" });
  const minute = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  const clock = (at: number, minutes?: boolean) => (minutes ? minute : hour).format(at);
  const days = forecast.days.map((day) => (day.date === today ? "Rest of today" : day.date === tomorrow ? "Tomorrow" : weekday(day.date))
    + " (" + day.date + "): " + day.text.toLowerCase() + ", high " + day.high + unit + ", low " + day.low + unit + ", " + wet(day) + ".");
  const hours = forecast.hours.filter((_, n) => n % 3 === 0).map((hour) => clock(hour.at) + " " + hour.temp + unit + (hour.rain > 0 ? " (" + wet(hour) + ")" : ""));
  const sun = [forecast.today.sunrise ? "sunrise " + clock(forecast.today.sunrise, true) : "", forecast.today.sunset ? "sunset " + clock(forecast.today.sunset, true) : ""].filter(Boolean).join(", ");
  return [
    "Weather where the person is (" + forecast.place.city + (forecast.place.source === "ip" ? ", a guess from their internet connection" : "") + "), from MET Norway as of " + clock(forecast.at, true) + ":",
    "Now: " + forecast.now.text.toLowerCase() + ", " + forecast.now.temp + unit + ", feels like " + forecast.now.feels + unit + ", wind " + forecast.now.wind + " " + wind + ", humidity " + forecast.now.humidity + "%" + (sun ? "; " + sun : "") + ".",
    ...(hours.length ? ["Next hours: " + hours.join(", ") + "."] : []),
    ...days,
    ...(guide ? ["If this forecast answers the question, answer in one short sentence without web_search, saying it's according to MET Norway. Use web_search for somewhere else or when the time requested isn't covered."] : []),
  ].join("\n");
}

/** Whether a request asks about the weather, so its run gets the forecast note. */
export const WEATHER = /\b(weather|forecast|temperature|degrees|rain\w*|umbrella|snow\w*|sunny|sunrise|sunset|cloudy|wind|windy|hot|cold|warm|chilly|freezing|humid\w*|storm\w*|jacket|coat|sweater|shorts)\b/i;
