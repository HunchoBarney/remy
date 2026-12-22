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

/** Where each US area code keeps time; one that spans two zones lists both. */
const ZONES: [string, string[]][] = [
  ["201 202 203 207 212 215 216 220 223 227 229 231 234 239 240 248 252 260 267 272 276 283 301 302 304 305 313 315 317 321 324 326 329 330 332 336 339 347 351 352 363 380 386 401 404 407 410 412 413 419 423 434 436 440 443 445 463 465 470 472 475 478 484 502 508 513 516 517 518 540 551 561 567 570 571 582 585 586 603 606 607 609 610 614 616 617 631 640 645 646 656 667 678 679 680 681 689 703 704 706 716 717 718 724 727 728 732 734 740 743 754 757 762 765 770 772 774 781 786 802 803 804 810 813 814 821 826 828 835 838 839 843 845 848 854 856 857 859 860 862 863 864 865 878 904 908 910 912 914 917 919 929 934 937 941 943 947 948 954 959 973 978 980 984 989", ["America/New_York"]],
  ["205 210 214 217 218 219 224 225 228 251 254 256 262 274 281 309 312 314 316 318 319 320 325 327 331 334 337 346 353 361 402 405 409 414 417 430 432 447 464 469 479 501 504 507 512 515 531 534 539 557 563 572 573 580 601 608 612 615 618 620 629 630 636 641 651 659 660 662 682 708 712 713 715 726 730 731 737 763 769 773 779 785 806 815 816 817 830 832 847 861 870 872 901 903 913 918 920 924 931 936 938 940 945 952 956 972 975 979 985", ["America/Chicago"]],
  ["303 307 385 406 435 505 575 719 720 801 915 970 983", ["America/Denver"]],
  ["480 520 602 623 928", ["America/Phoenix"]],
  ["206 209 213 253 279 310 323 341 350 357 360 369 408 415 424 425 442 458 503 509 510 530 541 559 562 564 619 626 628 650 657 661 669 702 707 714 725 747 760 775 805 818 820 831 837 840 858 909 916 925 949 951 971", ["America/Los_Angeles"]],
  ["448 850 812 930 270 364 906", ["America/New_York", "America/Chicago"]],
  ["308 605 701", ["America/Chicago", "America/Denver"]],
  ["208 986", ["America/Denver", "America/Los_Angeles"]],
  ["907", ["America/Anchorage", "America/Adak"]],
  ["808", ["Pacific/Honolulu"]],
];
const EVERYWHERE = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"];
const zoneOf = new Map(ZONES.flatMap(([list, zones]) => list.split(" ").map((area) => [area, zones] as const)));

/** The hours Remy may call someone else, by their clock: California bars automatic calls before 9, and 8 leaves an hour before the federal limit. */
export const CALL_FROM = 9 * 60;
export const CALL_UNTIL = 20 * 60;

/** Whether it's a decent hour where `number` rings: everywhere its area code covers, and in every mainland zone when that isn't known. */
export function decentHour(number: string, at: number, timeZone: string): boolean {
  const area = number.slice(2, 5);
  const zones = TOLL_FREE.has(area) ? [timeZone] : zoneOf.get(area) ?? EVERYWHERE;
  return zones.every((zone) => {
    const minute = minuteOfDay(at, zone);
    return minute >= CALL_FROM && minute < CALL_UNTIL;
  });
}

const LONG: Record<string, string> = { st: "street", ave: "avenue", rd: "road" };
/** The words of a name, to tell whether two name the same place. */
export const wordsOf = (text: string): string[] => (text.toLowerCase().replace(/['’]s\b/g, "").replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => LONG[word] ?? word);
/** Words for what a place is, which its listed name often leaves out. The first ones fit any business. */
const ANY_PLACE = ["store", "shop", "place", "business", "company", "location"];
export const KIND = new Set([...ANY_PLACE, "restaurant", "office"]);
const nameless = (said: string) => wordsOf(said.replace(/^(?:the|that|this)\s+/i, ""));
/** Whether he only said what the place is: "the store". `any`: with a word that fits every business. */
export const onlyKind = (said: string, any = false): boolean => { const asked = nameless(said); return asked.length > 0 && asked.every((word) => (any ? ANY_PLACE.includes(word) : KIND.has(word))); };
/** Whether every word he used for a call is in the name it has. `loosely`: but for a word like "store". */
export const namesCall = (name: string, said: string, loosely = false): boolean => {
  const asked = nameless(said).filter((word) => !loosely || word === "office" || !KIND.has(word));
  return asked.length > 0 && asked.every((word) => wordsOf(name).includes(word));
};
