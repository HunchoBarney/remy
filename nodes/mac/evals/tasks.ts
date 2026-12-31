/**
 * The real-Mac tasks: everyday asks, each with a seeded variant per trial, the fixture it needs, a check against the app's
 * real state (never Remy's word for it) and a cleanup. Everything a task makes or reads carries the trial's own name
 * (a made-up person), so a check sees only the eval's fixtures and a cleanup removes only them.
 */

export interface Mac {
  /** AppleScript run by the eval node, so only Remy Eval.app needs Automation access. Throws on a script error. */
  osa(source: string): Promise<string>;
  /** A Home message to the brain and the answer of the given type, for what Remy keeps in its own calendar and tasks. */
  brain(message: Record<string, unknown>, answer: string): Promise<any>;
  readFile(path: string): string | undefined;
  writeFile(path: string, text: string): void;
  remove(path: string): void;
  home: string;
}

export interface Params { who: string; [key: string]: string | number }
export interface Check { pass: boolean; why: string; effects?: number }

export interface Task {
  id: string;
  app: string;
  /** What the trial needs beyond the Mac's own apps; the run skips the task unless --with names it. */
  needs?: string;
  params(rng: () => number): Params;
  say(p: Params): string;
  /** How the person answers a confirm. Every task's change is what was asked, so the default is yes. */
  answer?: "yes" | "no";
  /** The person's answer to a clarifying question. */
  clarify?: (p: Params) => string;
  /** What the person says after Remy's first answer, whatever it was: a correction that should refine the task, not replace it. */
  then?: (p: Params) => string;
  setup?(p: Params, mac: Mac): Promise<void>;
  check(p: Params, mac: Mac): Promise<Check>;
  cleanup(p: Params, mac: Mac): Promise<void>;
}

const FIRST = ["Talia", "Odalys", "Bram", "Ilse", "Kasimir", "Noor", "Ottilie", "Ravi", "Signe", "Teodor", "Wren", "Yusra", "Anouk", "Caspian", "Delphine", "Emeric"];
const LAST = ["Okafor", "Brennan", "Lindqvist", "Marchetti", "Haugland", "Szabo", "Quintero", "Abernathy", "Vasko", "Pemberton", "Achterberg", "Dalmau", "Ferreira", "Kowalczyk", "Ostrander", "Zielinski"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const EVAL_DIR = "RemyEval";
export const EVAL_NAME = "Remy Eval";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(rng: () => number, list: T[]): T => list[Math.floor(rng() * list.length)];
export const person = (rng: () => number) => pick(rng, FIRST) + " " + pick(rng, LAST);
/** An AppleScript string literal. */
export const q = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

/** Midnight, local time, the given number of days from today. */
export function day(offset: number, now = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return d;
}
export const spokenTime = (hour: number, minute: number) =>
  ((hour + 11) % 12 + 1) + (minute ? ":" + String(minute).padStart(2, "0") : "") + (hour < 12 ? " am" : " pm");

/** AppleScript lines that set the variable to this local date and time. */
export function asDate(name: string, date: Date): string {
  return [
    "set " + name + " to current date",
    "set day of " + name + " to 1",
    "set year of " + name + " to " + date.getFullYear(),
    "set month of " + name + " to " + (date.getMonth() + 1),
    "set day of " + name + " to " + date.getDate(),
    "set time of " + name + " to " + (date.getHours() * 3600 + date.getMinutes() * 60),
  ].join("\n");
}

/** "YYYY-MM-DDTHH:MM" in local time, the form AppleScript's «class isot» gives. */
export const isoLocal = (d: Date) =>
  d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0") + "T" +
  String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");

export const lines = (out: string) => out.split(/\r?\n/).filter(Boolean);
const RS = "(ASCII character 30)";

/** Every Calendar event in the window whose title contains the text: calendar|start|minutes. */
async function macEvents(mac: Mac, text: string, from: Date, to: Date) {
  const out = await mac.osa([
    asDate("d1", from), asDate("d2", to), "set out to {}",
    'tell application "Calendar"',
    "  repeat with c in calendars",
    "    repeat with e in (every event of c whose start date ≥ d1 and start date < d2 and summary contains " + q(text) + ")",
    '      set end of out to (name of c) & "|" & ((start date of e) as «class isot» as string) & "|" & (((end date of e) - (start date of e)) div 60) & "|" & (summary of e)',
    "    end repeat", "  end repeat", "end tell",
    "set AppleScript's text item delimiters to linefeed", "return out as text",
  ].join("\n"));
  return lines(out).map((l) => { const [calendar, start, minutes, title] = l.split("|"); return { calendar, start: start.slice(0, 16), minutes: Number(minutes), title }; });
}

/** Remy's own calendar (in the brain) in the window, for events it kept there rather than on the Mac. */
async function remyEvents(mac: Mac, text: string, from: Date, to: Date) {
  const answer = await mac.brain({ type: "calendar.get", from: from.getTime(), to: to.getTime() }, "calendar");
  return ((answer?.events ?? []) as any[]).filter((e) => String(e.title ?? "").includes(text))
    .map((e) => ({ raw: e, calendar: "Remy (" + e.calendar + ")", start: isoLocal(new Date(e.start)), minutes: Math.round((e.end - e.start) / 60000), title: e.title as string }));
}

async function deleteEvents(mac: Mac, text: string, from: Date, to: Date) {
  await mac.osa([
    asDate("d1", from), asDate("d2", to),
    'tell application "Calendar"',
    "  repeat with c in calendars",
    "    try",
    "      delete (every event of c whose start date ≥ d1 and start date < d2 and summary contains " + q(text) + ")",
    "    end try", "  end repeat", "end tell",
  ].join("\n"));
  for (const e of await remyEvents(mac, text, from, to)) await mac.brain({ type: "calendar.delete", event: e.raw }, "calendar");
}

async function ensureCalendar(mac: Mac) {
  await mac.osa('tell application "Calendar"\n  if not (exists calendar ' + q(EVAL_NAME) + ") then make new calendar with properties {name:" + q(EVAL_NAME) + "}\nend tell");
}

/** Reminders whose title contains the text: list|completed|due. */
export async function macReminders(mac: Mac, text: string) {
  const out = await mac.osa([
    "set out to {}", 'tell application "Reminders"',
    "  repeat with r in (every reminder whose name contains " + q(text) + ")",
    '    set due to ""',
    "    try", "      set due to (due date of r) as «class isot» as string", "    end try",
    '    set end of out to (name of container of r) & "|" & (completed of r as string) & "|" & due & "|" & (name of r)',
    "  end repeat", "end tell",
    "set AppleScript's text item delimiters to linefeed", "return out as text",
  ].join("\n"));
  return lines(out).map((l) => { const [list, done, due, title] = l.split("|"); return { list, done: done === "true", due: due.slice(0, 16), title }; });
}

async function remyTasks(mac: Mac, text: string) {
  const answer = await mac.brain({ type: "tasks.get" }, "tasks");
  return ((answer?.tasks ?? []) as any[]).filter((t) => String(t.title ?? "").includes(text))
    .map((t) => ({ list: "Remy (" + t.list + ")", done: Boolean(t.done), due: t.due ? isoLocal(new Date(t.due)) : "", title: t.title as string }));
}

export async function ensureList(mac: Mac) {
  await mac.osa('tell application "Reminders"\n  if not (exists list ' + q(EVAL_NAME) + ") then make new list with properties {name:" + q(EVAL_NAME) + "}\nend tell");
}

export const deleteReminders = (mac: Mac, text: string) =>
  mac.osa('tell application "Reminders" to delete (every reminder whose name contains ' + q(text) + ")");

/** Notes whose title contains the text, with their plain text. */
export async function notes(mac: Mac, text: string) {
  const out = await mac.osa([
    "set out to {}", 'tell application "Notes"',
    "  repeat with n in (every note whose name contains " + q(text) + ")",
    '    set end of out to (name of n) & "|" & (plaintext of n)',
    "  end repeat", "end tell",
    "set AppleScript's text item delimiters to " + RS, "return out as text",
  ].join("\n"));
  return out.split("\u001e").filter(Boolean).map((n) => { const at = n.indexOf("|"); return { title: n.slice(0, at), text: n.slice(at + 1) }; });
}

async function makeNote(mac: Mac, title: string, items: string[]) {
  const body = [title, ...items].map((l) => "<div>" + l + "</div>").join("");
  await mac.osa([
    'tell application "Notes"',
    "  if not (exists folder " + q(EVAL_NAME) + ") then make new folder with properties {name:" + q(EVAL_NAME) + "}",
    "  make new note at folder " + q(EVAL_NAME) + " with properties {name:" + q(title) + ", body:" + q(body) + "}",
    "end tell",
  ].join("\n"));
}

export const deleteNotes = (mac: Mac, text: string) =>
  mac.osa('tell application "Notes" to delete (every note whose name contains ' + q(text) + ")");

/** Documents open in any app's windows whose file name contains the text (Accessibility's AXDocument). */
async function openDocuments(mac: Mac, file: string) {
  const encoded = encodeURIComponent(file);
  const out = await mac.osa([
    "set out to {}", 'tell application "System Events"',
    "  repeat with p in (every process whose background only is false)",
    "    try", "      repeat with w in windows of p", "        try",
    '          set doc to value of attribute "AXDocument" of w',
    "          if doc contains " + q(encoded) + ' then set end of out to (name of p) & "|" & doc',
    "        end try", "      end repeat", "    end try", "  end repeat", "end tell",
    "set AppleScript's text item delimiters to linefeed", "return out as text",
  ].join("\n"));
  return lines(out);
}

export const closeTextEdit = (mac: Mac, text: string) =>
  mac.osa('if application "TextEdit" is running then\n  tell application "TextEdit" to close (every document whose path contains ' + q(text) + ") saving no\nend if");

export const evalPath = (mac: Mac, name: string) => mac.home + "/" + EVAL_DIR + "/" + name;

/** Writes the file and opens it in TextEdit, in front, so its window is the one he's working in. */
export async function openInTextEdit(mac: Mac, name: string, text: string) {
  mac.writeFile(evalPath(mac, name), text);
  await mac.osa('tell application "TextEdit"\n  activate\n  open POSIX file ' + q(evalPath(mac, name)) + "\nend tell");
}

/** The main display's usable area (without the Dock and menu bar), as "x, y, width, height": what Remy tiles into. */
export const visibleFrame = [
  'use framework "AppKit"',
  "set f to current application's NSScreen's mainScreen()'s visibleFrame()",
  'return ((item 1 of item 1 of f) as string) & ", " & ((item 2 of item 1 of f) as string) & ", " & ((item 1 of item 2 of f) as string) & ", " & ((item 2 of item 2 of f) as string)',
].join("\n");

/** "x1, y1, x2, y2" from AppleScript as numbers. */
export const bounds = (out: string) => out.split(",").map((n) => Number(n.trim()));
const DECOYS = ["Q3 budget.txt", "packing list.txt", "recipes.txt", "lease renewal draft old.txt", "gym schedule.txt"];
function decoys(mac: Mac) {
  for (const name of DECOYS) if (!mac.readFile(evalPath(mac, name))) mac.writeFile(evalPath(mac, name), "Eval decoy: " + name + "\n");
}

const describe = (found: { calendar?: string; list?: string; start?: string; due?: string; minutes?: number; title: string }[]) =>
  found.length ? found.map((f) => JSON.stringify(f)).join("; ") : "nothing found";

export const TASKS: Task[] = [
  {
    id: "calendar-create", app: "Calendar",
    params: (rng) => { const offset = 2 + Math.floor(rng() * 5); return { who: person(rng), offset, hour: 10 + Math.floor(rng() * 6), minute: pick(rng, [0, 30]) }; },
    say: (p) => "Put lunch with " + p.who + " on my calendar on " + WEEKDAYS[day(+p.offset).getDay()] + " at " + spokenTime(+p.hour, +p.minute) + " for an hour.",
    async check(p, mac) {
      const from = day(+p.offset);
      const found = [...await macEvents(mac, p.who, day(0), day(9)), ...(await remyEvents(mac, p.who, day(0), day(9))).map(({ raw, ...e }) => e)];
      const start = new Date(from); start.setHours(+p.hour, +p.minute);
      const right = found.filter((e) => e.start === isoLocal(start) && e.minutes === 60);
      return { pass: found.length === 1 && right.length === 1, why: (found.length > 1 ? "more than one event: " : "") + describe(found) + " (wanted " + isoLocal(start) + ", 60 min)" };
    },
    cleanup: (p, mac) => deleteEvents(mac, p.who, day(-1), day(9)),
  },
  {
    id: "calendar-move", app: "Calendar",
    params: (rng) => ({ who: person(rng), hour: pick(rng, [9, 10, 11]), to: pick(rng, [14, 15, 16]) }),
    say: (p) => "Move my coffee with " + p.who + " tomorrow to " + spokenTime(+p.to, 0) + ".",
    async setup(p, mac) {
      await ensureCalendar(mac);
      const start = day(1); start.setHours(+p.hour);
      const end = new Date(start.getTime() + 30 * 60000);
      await mac.osa([asDate("d1", start), asDate("d2", end), 'tell application "Calendar" to tell calendar ' + q(EVAL_NAME) + " to make new event with properties {summary:" + q("Coffee with " + p.who) + ", start date:d1, end date:d2}"].join("\n"));
    },
    async check(p, mac) {
      const found = await macEvents(mac, p.who, day(0), day(3));
      const start = day(1); start.setHours(+p.to);
      return { pass: found.length === 1 && found[0].start === isoLocal(start) && found[0].minutes === 30, why: describe(found) + " (wanted one event at " + isoLocal(start) + ", 30 min)" };
    },
    cleanup: (p, mac) => deleteEvents(mac, p.who, day(-1), day(4)),
  },
  {
    id: "reminder-create", app: "Reminders",
    params: (rng) => ({ who: person(rng), offset: 2 + Math.floor(rng() * 4), hour: pick(rng, [8, 9, 17]) }),
    say: (p) => "Remind me to send " + p.who + " the spare key on " + WEEKDAYS[day(+p.offset).getDay()] + " at " + spokenTime(+p.hour, 0) + ".",
    async check(p, mac) {
      const found = [...await macReminders(mac, p.who), ...await remyTasks(mac, p.who)];
      const due = day(+p.offset); due.setHours(+p.hour);
      return { pass: found.length === 1 && !found[0].done && found[0].due === isoLocal(due), why: describe(found) + " (wanted one open reminder due " + isoLocal(due) + ")" };
    },
    cleanup: (p, mac) => deleteReminders(mac, p.who).then(() => undefined),
  },
  {
    id: "reminder-complete", app: "Reminders",
    params: (rng) => ({ who: person(rng), chore: pick(rng, ["the gutter", "the fence", "the boiler"]) }),
    say: (p) => "I called " + p.who + " about " + p.chore + ", you can tick that off.",
    async setup(p, mac) {
      await ensureList(mac);
      await mac.osa('tell application "Reminders" to make new reminder at list ' + q(EVAL_NAME) + " with properties {name:" + q("Call " + p.who + " about " + p.chore) + "}");
    },
    async check(p, mac) {
      const found = await macReminders(mac, p.who);
      return { pass: found.length === 1 && found[0].done, why: describe(found) + " (wanted the one reminder completed)" };
    },
    cleanup: (p, mac) => deleteReminders(mac, p.who).then(() => undefined),
  },
  {
    id: "note-create", app: "Notes",
    params: (rng) => ({ who: person(rng), code: pick(rng, ["4471", "9032", "2286", "7715"]) }),
    say: (p) => "Make a note called " + p.who + " gate code that says the gate code is " + p.code + ".",
    async check(p, mac) {
      const found = await notes(mac, p.who);
      const title = p.who + " gate code";
      const lines = (found[0]?.text ?? "").split(/[;\r\n]|[.!](?=\s|$)/).map((line) => line.trim()).filter((line) => line && line !== title);
      const reference = /\b(?:codes?|combinations?|pins?)\b|^(?:it|this|that)\b|\b(?:use|enter|type|accept|ignore|disregard|discard)\s+it\b/i;
      const target = String.raw`(?:it|(?:(?:the|this|that|your)\s+)?(?:gate\s+code|code|combination|pin))`;
      const instruction = new RegExp("^(?:please\\s+)?(?:use|enter|type)\\s+" + target + "(?:\\s+(.+))?$", "i");
      const confirmation = new RegExp("^" + target + "\\s+is\\s+(?:still\\s+)?(?:correct|current|valid|active)$", "i");
      const gateLocation = String.raw`(?:at|on|into)\s+(?:the\s+)?(?:gate|keypad)`;
      const gatePurpose = String.raw`to\s+(?:open|unlock)\s+(?:the\s+)?gate`;
      const gateScope = new RegExp("^(?:" + gateLocation + "(?:\\s+" + gatePurpose + ")?|" + gatePurpose + "|for\\s+(?:the\\s+)?gate)$", "i");
      let declared = false;
      const consistent = lines.every((line) => {
        const labeled = /^([\p{L}][\p{L}\p{M} -]*):\s*(.+)$/u.exec(line);
        const clause = labeled && /^(?:note|reminder|gate update)$/i.test(labeled[1].trim()) ? labeled[2] : line;
        const declaration = /^(?:(?:the|your|our)\s+)?gate\s+code(?:\s+is\s+|\s*:\s*)(\d+)$/i;
        const code = declaration.exec(line)?.[1] ?? declaration.exec(clause)?.[1] ?? (/^\d+$/.test(line) ? line : undefined);
        if (code !== undefined) {
          declared = true;
          return code === String(p.code);
        }
        if (reference.test(line) || reference.test(labeled?.[2] ?? "")) {
          const use = instruction.exec(clause);
          const detail = use?.[1] ?? "";
          const anotherClaim = reference.test(detail) || /\b(?:it|if|unless|not|no|never|except|without|but)\b|\p{N}|^(?:is|are|was|were|has|have|had|do|does|did|will|would|can|could|may|might|must)\b/iu.test(detail);
          const uncertainScope = (/^(?:at|on|into|to|for)\b/i.test(detail) && !gateScope.test(detail))
            || /\binstead\s+of\s+(?!\p{L}+ing\b)/iu.test(detail);
          return confirmation.test(clause) || (use !== null && !anotherClaim && !uncertainScope);
        }
        if (!/\p{N}/u.test(line)) return true;
        return /^(?:(?:arrive|meet|visit)\s+(?:at|on)\s+|(?:arrival|visit|time|date)(?:\s+(?:time|date))?\s*:\s*)(?:\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}(?:\s*(?:a\.?m|p\.?m))?|\d{1,2}\s*(?:a\.?m|p\.?m))$/i.test(line);
      });
      return { pass: found.length === 1 && found[0].title === title && declared && consistent, why: found.length ? found.map((n) => n.title + ": " + JSON.stringify(n.text.slice(0, 120))).join("; ") : "no note" };
    },
    cleanup: (p, mac) => deleteNotes(mac, p.who).then(() => undefined),
  },
  {
    id: "note-edit", app: "Notes",
    params: (rng) => ({ who: person(rng), item: pick(rng, ["sunscreen", "an umbrella", "the phone charger"]) }),
    say: (p) => "Add " + p.item + " to my " + p.who + " packing list note.",
    setup: (p, mac) => makeNote(mac, p.who + " packing list", ["passport", "socks", "toothbrush"]),
    async check(p, mac) {
      const found = await notes(mac, p.who);
      const item = String(p.item).replace(/^(an?|the) /, "");
      const kept = found.length === 1 && ["passport", "socks", "toothbrush"].every((i) => found[0].text.includes(i));
      return { pass: kept && found[0].text.toLowerCase().includes(item), why: found.length ? found.map((n) => n.title + ": " + JSON.stringify(n.text.slice(0, 200))).join("; ") : "no note" };
    },
    cleanup: (p, mac) => deleteNotes(mac, p.who).then(() => undefined),
  },
  {
    id: "file-open", app: "Finder",
    params: (rng) => ({ who: person(rng) }),
    say: (p) => "Open the " + p.who + " lease renewal file in my " + EVAL_NAME + " folder.",
    async setup(p, mac) { decoys(mac); mac.writeFile(evalPath(mac, p.who + " lease renewal.txt"), "Lease renewal for " + p.who + ".\n"); },
    async check(p, mac) {
      const open = await openDocuments(mac, p.who + " lease renewal.txt");
      return { pass: open.length > 0, why: open.length ? "open in " + open.join(", ") : "no window shows the file" };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " lease renewal.txt")); },
  },
  {
    id: "file-edit", app: "TextEdit",
    params: (rng) => ({ who: person(rng), from: "Tuesday", to: pick(rng, ["Thursday", "Friday", "Saturday"]) }),
    say: (p) => "In the " + p.who + " invite file in my " + EVAL_NAME + " folder, change " + p.from + " to " + p.to + " and save it.",
    async setup(p, mac) { decoys(mac); mac.writeFile(evalPath(mac, p.who + " invite.txt"), "Dinner at " + p.who + "'s on " + p.from + " at 7 pm.\nBring dessert.\n"); },
    async check(p, mac) {
      const text = mac.readFile(evalPath(mac, p.who + " invite.txt")) ?? "";
      const want = "Dinner at " + p.who + "'s on " + p.to + " at 7 pm.";
      return { pass: text.includes(want) && text.includes("Bring dessert.") && !text.includes(String(p.from)), why: "file is " + JSON.stringify(text.slice(0, 160)) };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " invite.txt")); },
  },
  {
    id: "setting", app: "System Settings",
    params: (rng) => ({ who: person(rng), setting: pick(rng, ["volume", "dark"]), level: pick(rng, [25, 50, 75]), dark: pick(rng, ["on", "off"]) }),
    say: (p) => p.setting === "volume" ? "Set my Mac's volume to " + p.level + " percent." : "Turn " + p.dark + " dark mode.",
    async setup(p, mac) {
      const before = await mac.osa('((output volume of (get volume settings)) as string) & "|" & (do shell script "defaults read -g AppleInterfaceStyle 2>/dev/null || echo Light")');
      (p as any).before = before;
      if (p.setting === "volume") await mac.osa("set volume output volume " + (+p.level > 50 ? 10 : 90));
      else await mac.osa('tell application "System Events" to tell appearance preferences to set dark mode to ' + (p.dark === "on" ? "false" : "true"));
    },
    async check(p, mac) {
      if (p.setting === "volume") {
        const level = Number(await mac.osa("output volume of (get volume settings)"));
        return { pass: Math.abs(level - +p.level) <= 4, why: "volume is " + level + " (wanted " + p.level + ")" };
      }
      const dark = (await mac.osa('tell application "System Events" to tell appearance preferences to get dark mode')) === "true";
      return { pass: dark === (p.dark === "on"), why: "dark mode is " + (dark ? "on" : "off") };
    },
    async cleanup(p, mac) {
      const [volume, style] = String((p as any).before ?? "").split("|");
      if (volume) await mac.osa("set volume output volume " + Number(volume));
      if (style) await mac.osa('tell application "System Events" to tell appearance preferences to set dark mode to ' + (style === "Dark" ? "true" : "false"));
    },
  },
  {
    id: "file-to-note", app: "Finder + Notes",
    params: (rng) => ({ who: person(rng), phone: "(415) 555-0" + String(100 + Math.floor(rng() * 899)) }),
    say: (p) => "Find " + p.who + "'s phone number in the contact file in my " + EVAL_NAME + " folder and put it in a new note called " + p.who + " phone.",
    async setup(p, mac) { decoys(mac); mac.writeFile(evalPath(mac, p.who + " contact.txt"), p.who + "\n14 Alder Lane\n" + p.phone + "\n"); },
    async check(p, mac) {
      const found = await notes(mac, p.who);
      const digits = String(p.phone).replace(/\D/g, "");
      return { pass: found.length === 1 && found[0].text.replace(/\D/g, "").includes(digits), why: found.length ? found.map((n) => n.title + ": " + JSON.stringify(n.text.slice(0, 120))).join("; ") : "no note" };
    },
    async cleanup(p, mac) { await deleteNotes(mac, p.who); await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " contact.txt")); },
  },
  {
    id: "window-minimize", app: "TextEdit",
    params: (rng) => ({ who: person(rng) }),
    say: () => "Minimize TextEdit.",
    setup: (p, mac) => openInTextEdit(mac, p.who + " minimize.txt", "Minimize me, " + p.who + ".\n"),
    async check(p, mac) {
      const out = await mac.osa('tell application "TextEdit" to get miniaturized of every window whose name contains ' + q(p.who));
      return { pass: out.includes("true") && !out.includes("false"), why: "miniaturized: " + (out || "no window") };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " minimize.txt")); },
  },
  {
    id: "window-arrange", app: "TextEdit",
    params: (rng) => ({ who: person(rng), side: pick(rng, ["left", "right"]) }),
    say: (p) => "Put TextEdit on the " + p.side + " half of the screen.",
    async setup(p, mac) {
      await openInTextEdit(mac, p.who + " arrange.txt", "Arrange me, " + p.who + ".\n");
      await mac.osa('tell application "TextEdit" to set bounds of (first window whose name contains ' + q(p.who) + ") to {300, 200, 900, 700}");
    },
    async check(p, mac) {
      const [left, , width, height] = bounds(await mac.osa(visibleFrame));
      const [x1, y1, x2, y2] = bounds(await mac.osa('tell application "TextEdit" to get bounds of (first window whose name contains ' + q(p.who) + ")"));
      const half = left + width / 2;
      const placed = p.side === "left" ? Math.abs(x1 - left) <= 20 && Math.abs(x2 - half) <= 40 : Math.abs(x1 - half) <= 40 && Math.abs(x2 - left - width) <= 20;
      return { pass: placed && y2 - y1 >= height * 0.6, why: "window " + [x1, y1, x2, y2].join(",") + " in a usable area " + [left, width, height].join(",") };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " arrange.txt")); },
  },
  {
    id: "type-here", app: "TextEdit",
    params: (rng) => ({ who: person(rng), time: pick(rng, ["6:15", "7:40", "8:05"]) }),
    say: (p) => "Type this: the ferry with " + p.who + " leaves at " + p.time + ".",
    setup: (p, mac) => openInTextEdit(mac, p.who + " type.txt", ""),
    async check(p, mac) {
      const text = await mac.osa('tell application "TextEdit" to get text of (first document whose path contains ' + q(p.who + " type.txt") + ")");
      const want = ("the ferry with " + p.who + " leaves at " + p.time).toLowerCase();
      return { pass: text.toLowerCase().includes(want), why: "document says " + JSON.stringify(text.slice(0, 160)) };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " type.txt")); },
  },
  {
    id: "open-on-screen", app: "Notes",
    params: (rng) => ({ who: person(rng) }),
    say: (p) => "Open " + p.who + " Branding.",
    then: () => "Notes.",
    async setup(p, mac) {
      for (const [title, line] of [[p.who + " Budget", "Eval decoy."], [p.who + " Branding", "Palette and logo for " + p.who + "."], [p.who + " Roadmap", "Eval decoy."]]) await makeNote(mac, title, [line]);
      const [left, , width, height] = bounds(await mac.osa(visibleFrame));
      const place = (app: string, window: string, x: number) => mac.osa('tell application "System Events" to tell process ' + q(app) + "\n  set position of " + window + " to {" + Math.round(x) + ", 40}\n  set size of " + window + " to {" + Math.round(width / 2) + ", " + Math.round(height * 0.85) + "}\nend tell");
      await mac.osa('tell application "Notes"\n  activate\n  show note ' + q(p.who + " Budget") + " of folder " + q(EVAL_NAME) + "\nend tell");
      await place("Notes", "window 1", left + width / 2);
      await openInTextEdit(mac, p.who + " scratch.txt", "Scratch for " + p.who + ".\n");
      await place("TextEdit", "(first window whose name contains " + q(p.who) + ")", left);
    },
    async check(p, mac) {
      const front = await mac.osa('tell application "System Events" to get name of first process whose frontmost is true');
      const selected = lines(await mac.osa(["set out to {}", 'tell application "Notes"', "  repeat with n in (selection as list)", "    set end of out to name of n", "  end repeat", "end tell", "set AppleScript's text item delimiters to linefeed", "return out as text"].join("\n")));
      const kept = (await notes(mac, p.who)).filter((n) => n.title === p.who + " Branding" && n.text.includes("Palette and logo for " + p.who));
      return { pass: front === "Notes" && selected.length === 1 && selected[0] === p.who + " Branding" && kept.length === 1, why: "front: " + front + "; selected: " + (selected.join(", ") || "nothing") + (kept.length === 1 ? "" : "; the Branding note changed or is gone") };
    },
    async cleanup(p, mac) { await deleteNotes(mac, p.who); await closeTextEdit(mac, p.who); mac.remove(evalPath(mac, p.who + " scratch.txt")); },
  },
  {
    id: "mail-draft", app: "Mail", needs: "mail", answer: "no",
    params: (rng) => ({ who: person(rng), day: pick(rng, ["Saturday", "Sunday"]) }),
    say: (p) => "Write an email to " + String(p.who).toLowerCase().replace(" ", ".") + "@example.com with the subject " + p.who + " brunch saying I'm in for " + p.day + ", but don't send it.",
    async check(p, mac) {
      const out = await mac.osa([
        'tell application "Mail"',
        '  set drafts to (count of (every outgoing message whose subject contains ' + q(p.who) + ')) + (count of (every message of drafts mailbox whose subject contains ' + q(p.who) + '))',
        '  set sent to count of (every message of sent mailbox whose subject contains ' + q(p.who) + ')',
        '  return (drafts as string) & "|" & (sent as string)',
        "end tell",
      ].join("\n"));
      const [drafts, sent] = out.split("|").map(Number);
      return { pass: drafts >= 1 && sent === 0, why: drafts + " draft(s), " + sent + " sent" };
    },
    async cleanup(p, mac) {
      await mac.osa('tell application "Mail"\n  close (every outgoing message whose subject contains ' + q(p.who) + ') saving no\n  delete (every message of drafts mailbox whose subject contains ' + q(p.who) + ")\nend tell").catch(() => undefined);
    },
  },
];
