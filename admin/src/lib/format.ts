export const dollars = (cents: number, digits = 2) => `$${(cents / 100).toFixed(digits)}`;

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });
export function ago(at: number | undefined, now = Date.now()): string {
  if (!at) return "—";
  const seconds = Math.round((at - now) / 1000);
  if (Math.abs(seconds) < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return rtf.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}

export const date = (at: number) => new Date(at).toLocaleDateString("en", { month: "short", day: "numeric" });
export const time = (at: number) => new Date(at).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" });
export const weekday = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en", { weekday: "narrow", timeZone: "UTC" });
