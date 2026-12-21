/** Which numbers Remy may dial. Everything it can't place is refused, so a wrong or costly number never rings. */

const US = /^\+1([2-9]\d\d)([2-9]\d\d)(\d{4})$/;
const codes = (list: string) => new Set(list.split(" "));
/** Countries that share +1 with the US but have their own rates and calling rules, then US territories. */
const ELSEWHERE = codes("204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 460 468 474 506 514 519 548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942 "
  + "242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 340 670 671 684 787 939");
/** Codes that bill the caller, follow a person around or aren't ordinary phones. */
const SPECIAL = codes("500 521 522 523 524 525 526 527 528 529 533 544 566 577 588 600 700 710 900");
const TOLL_FREE = codes("800 833 844 855 866 877 888");

/** A US number as +1 and ten digits, from however it was written; undefined when it isn't one. */
export function usNumber(written: unknown): string | undefined {
  if (typeof written !== "string" || written.length > 40 || /[a-z]/i.test(written.replace(/\s*(?:ext\.?|x)\s*\d+$/i, ""))) return undefined;
  if (/\s*(?:ext\.?|x)\s*\d+$/i.test(written)) return undefined;
  const digits = written.replace(/[^\d+]/g, "");
  const full = /^\+1\d{10}$/.test(digits) ? digits : /^1\d{10}$/.test(digits) ? `+${digits}` : /^\d{10}$/.test(digits) ? `+1${digits}` : undefined;
  return full && US.test(full) ? full : undefined;
}

export type Refused = "not_us" | "special" | "emergency" | "own_number";
export type Dialable = { ok: true; number: string; tollFree: boolean } | { ok: false; reason: Refused };

/** Whether Remy may call `written` for the person. `own`: Remy's number and his, which a call for him never goes to. */
export function dialable(written: unknown, own: readonly (string | undefined)[] = []): Dialable {
  const short = typeof written === "string" ? written.replace(/\D/g, "") : "";
  if (/^1?(?:911|988|[2-9]11|112|999)$/.test(short)) return { ok: false, reason: "emergency" };
  const number = usNumber(written);
  if (!number) return { ok: false, reason: "not_us" };
  const [, area, exchange, line] = US.exec(number)!;
  if (ELSEWHERE.has(area)) return { ok: false, reason: "not_us" };
  if (SPECIAL.has(area) || area[1] === "9" || area.endsWith("11") || exchange === "976" || exchange.endsWith("11") || (exchange === "555" && line !== "1212" && !TOLL_FREE.has(area))) return { ok: false, reason: "special" };
  if (own.includes(number)) return { ok: false, reason: "own_number" };
  return { ok: true, number, tollFree: TOLL_FREE.has(area) };
}

/** How a number is read to the person: (415) 555-0123. */
export const shown = (number: string) => number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");

/** Minutes past midnight at `at` in `timeZone`. */
export function minuteOfDay(at: number, timeZone: string): number {
  const [hour, minute] = new Date(at).toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).split(":").map(Number);
  return (hour % 24) * 60 + minute;
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const clockMinute = (text: unknown): number | undefined => {
  const at = typeof text === "string" ? CLOCK.exec(text) : null;
  return at ? Number(at[1]) * 60 + Number(at[2]) : undefined;
};

/** Whether `at` falls in the quiet hours, which can run past midnight. The same start and end means none. */
export function quietAt(quiet: { from: string; to: string }, at: number, timeZone: string): boolean {
  const [from, to, now] = [clockMinute(quiet.from) ?? 0, clockMinute(quiet.to) ?? 0, minuteOfDay(at, timeZone)];
  return from === to ? false : from < to ? now >= from && now < to : now >= from || now < to;
}

export const localDay = (at: number, timeZone: string) => new Date(at).toLocaleDateString("en-CA", { timeZone });
