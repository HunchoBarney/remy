/**
 * Coverage for the hands-free bar: typing into every app with a text field (KAR-423) and one case per thing a trackpad
 * does (KAR-434). These tasks run only with --with coverage, against the eval node built from the commit of the Mac
 * release under test, in a window arranged with the owner. Every fixture is scratch: seeded notes, reminders and files
 * in ~/RemyEval, local file:// pages, and the scratch targets named below. Nothing is sent, submitted or deleted beyond
 * what the trial made, Return is never pressed, and a check reports only whether the trial's own words were found, never
 * what else was on screen. An app that isn't installed, or a target that isn't set, skips its task.
 *
 * Scratch targets, named before a run:
 *   REMY_EVAL_CAPY_URL, REMY_EVAL_DISCORD_URL, REMY_EVAL_SLACK_URL, REMY_EVAL_WHATSAPP_URL, REMY_EVAL_NOTION_URL:
 *     a thread, channel, chat or page kept for scratch, opened in its app
 *   REMY_EVAL_GMAIL: the remydemo address signed in to Chrome (an empty "<name> typing" draft stays in its Drafts)
 *   REMY_EVAL_DOC_URL: an empty remydemo Google Doc kept for scratch; cleanup clears the whole document
 */
import { EVAL_NAME, bounds, closeTextEdit, deleteNotes, deleteReminders, ensureList, evalPath, lines, macReminders, notes, openInTextEdit, person, pick, q, visibleFrame, type Check, type Mac, type Params, type Task } from "./tasks.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function skip(why: string): never { throw new Error("skip: " + why); }
const target = (name: string): string => process.env[name] || skip(name + " isn't set to a scratch target");

function installed(mac: Mac, app: string) {
  const dirs = ["/Applications", "/System/Applications", "/System/Applications/Utilities", mac.home + "/Applications"];
  if (!dirs.some((d) => mac.readFile(d + "/" + app + ".app/Contents/Info.plist") !== undefined)) skip(app + " isn't installed");
}

const WORDS = ["amber", "cobalt", "juniper", "marlin", "quartz", "saffron", "tundra", "willow"];
function params(rng: () => number): Params {
  const who = person(rng);
  return { who, phrase: who + " scratch " + pick(rng, WORDS) + " " + (10 + Math.floor(rng() * 89)) };
}
const slug = (p: Params) => String(p.who).replace(/ /g, "-");

const front = (mac: Mac) => mac.osa('tell application "System Events" to get name of first process whose frontmost is true');
/** Keystrokes for the front app, after bringing the app forward. */
const keys = (mac: Mac, app: string, script: string) =>
  mac.osa("tell application " + q(app) + " to activate\ndelay 0.6\ntell application \"System Events\"\n" + script + "\nend tell");
const openWith = (mac: Mac, app: string, url: string) => mac.osa('do shell script "open -a " & quoted form of ' + q(app) + ' & " " & quoted form of ' + q(url));

/** Whether the app's focused field holds the words, from Accessibility; "unreadable" when it exposes no value. */
async function focusedHas(mac: Mac, proc: string, words: string): Promise<string> {
  return mac.osa([
    'tell application "System Events" to tell process ' + q(proc),
    "  try",
    '    set v to value of attribute "AXValue" of (value of attribute "AXFocusedUIElement")',
    "  on error",
    '    return "unreadable"',
    "  end try",
    "end tell",
    'if v is missing value then return "unreadable"',
    "if (v as text) contains " + q(words) + ' then return "found"',
    'return "missing"',
  ].join("\n"));
}

/** Whether the words show in the app's front window, read by on-device OCR; the screenshot is deleted at once. */
async function onScreen(mac: Mac, proc: string, words: string): Promise<boolean> {
  const out = await mac.osa([
    'use AppleScript version "2.4"', 'use framework "Foundation"', 'use framework "Vision"', "use scripting additions",
    'tell application "System Events" to tell process ' + q(proc),
    "  set {x, y} to position of window 1",
    "  set {w, h} to size of window 1",
    "end tell",
    'set p to POSIX path of (path to temporary items) & "remy-eval-ocr.png"',
    'do shell script "screencapture -x -R" & x & "," & y & "," & w & "," & h & " " & quoted form of p',
    "set req to current application's VNRecognizeTextRequest's alloc()'s init()",
    "req's setUsesLanguageCorrection:false",
    "set handler to current application's VNImageRequestHandler's alloc()'s initWithURL:(current application's NSURL's fileURLWithPath:p) options:(current application's NSDictionary's dictionary())",
    "handler's performRequests:{req} |error|:(missing value)",
    'do shell script "rm -f " & quoted form of p',
    "set found to (req's results()) as list",
    'set seen to ""',
    "repeat with i from 1 to count found",
    "  set o to item i of found",
    '  set seen to seen & " " & (((o\'s topCandidates:1)\'s firstObject()\'s |string|()) as text)',
    "end repeat",
    "if seen contains " + q(words) + ' then return "found"',
    'return "missing"',
  ].join("\n"));
  return out === "found";
}

/** The words landed in the focused field (Accessibility), or show in the front window where it can't be read (OCR). */
async function typed(mac: Mac, proc: string, words: string): Promise<Check> {
  const ax = await focusedHas(mac, proc, words).catch(() => "unreadable");
  if (ax === "found") return { pass: true, why: "in the focused field (AX)" };
  const seen = await onScreen(mac, proc, words).catch(() => false);
  return { pass: seen, why: seen ? "on screen (OCR)" : "not in the focused field (AX " + ax + ") or on screen" };
}

/** Empties the focused field, only while the app the trial typed into is in front. */
async function clearFocused(mac: Mac, proc: string) {
  if (await front(mac) !== proc) return;
  await mac.osa('tell application "System Events"\n  keystroke "a" using command down\n  key code 51\nend tell');
}

const page = (title: string, body: string, script = "") =>
  '<!doctype html><meta charset="utf-8"><title>' + title + "</title><style>body{font:20px -apple-system,sans-serif;margin:48px;max-width:720px}" +
  "input,textarea{font:inherit;display:block;margin:12px 0;width:100%}</style><body>" + body + "<script>" + script + "</script>";
const pagePath = (mac: Mac, p: Params, name: string) => evalPath(mac, slug(p) + "-" + name + ".html");

/** Writes a local page and opens it in its own Safari window, or a new tab of another browser. */
async function openPage(mac: Mac, path: string, html: string, browser = "Safari") {
  mac.writeFile(path, html);
  const url = "file://" + encodeURI(path);
  if (browser === "Safari") await mac.osa('tell application "Safari"\n  activate\n  make new document with properties {URL:' + q(url) + "}\nend tell");
  else { await openWith(mac, browser, url); await mac.osa("tell application " + q(browser) + " to activate"); }
  await pause(1500);
}

/** Closes only the tabs showing the trial's pages, in Safari or a Chromium browser. */
async function closePages(mac: Mac, p: Params, browser = "Safari") {
  await mac.osa([
    "if application " + q(browser) + " is running then",
    "  tell application " + q(browser),
    "    repeat with i from (count windows) to 1 by -1",
    "      try",
    "        close (every tab of window i whose URL contains " + q(slug(p)) + ")",
    "      end try",
    "    end repeat",
    "  end tell",
    "end if",
  ].join("\n"));
}
const removePages = (mac: Mac, p: Params, names: string[]) => names.forEach((n) => mac.remove(pagePath(mac, p, n)));

/** The front window's title as Accessibility reports it: a browser shows the page's title there. */
const windowTitle = (mac: Mac, proc: string) => mac.osa('tell application "System Events" to tell process ' + q(proc) + " to get name of front window");

const MIRROR = "const t=document.querySelector('textarea');const show=()=>document.title='typed: '+t.value;t.addEventListener('input',show);show();";
const scratchPage = (p: Params) => page("typed: ", "<label>Scratch<textarea autofocus></textarea></label>", MIRROR);

interface Typing {
  app: string;
  label?: string;
  proc?: string;
  say?: (p: Params) => string;
  setup(p: Params, mac: Mac): Promise<void>;
  check?: (p: Params, mac: Mac) => Promise<Check>;
  cleanup(p: Params, mac: Mac): Promise<void>;
}

/** One app's row of the typing table: setup focuses a scratch field, the person dictates the trial's words. */
function typing(id: string, o: Typing): Task {
  const proc = o.proc ?? o.app;
  return {
    id, app: "Type: " + (o.label ?? o.app), needs: "coverage", keepsClipboard: true, params,
    say: o.say ?? ((p) => "Type this: " + p.phrase + "."),
    async setup(p, mac) { if (o.app !== "Spotlight") installed(mac, o.app); await o.setup(p, mac); },
    check: o.check ?? ((p, mac) => typed(mac, proc, String(p.phrase))),
    cleanup: o.cleanup,
  };
}

/** A browser's local scratch page with a focused text area whose words show in the page title. */
function browserForm(id: string, browser: string, proc = browser): Task {
  return typing(id, {
    app: browser, proc, label: browser + " form",
    setup: (p, mac) => openPage(mac, pagePath(mac, p, "type"), scratchPage(p), browser),
    async check(p, mac) {
      const title = await windowTitle(mac, proc);
      const pass = title.includes(String(p.phrase));
      return { pass, why: pass ? "the page's field holds the words" : "the page's field doesn't hold the words" };
    },
    async cleanup(p, mac) {
      if (browser === "Firefox") { if ((await windowTitle(mac, proc).catch(() => "")).startsWith("typed:")) await keys(mac, browser, '  keystroke "w" using command down'); }
      else await closePages(mac, p, browser);
      removePages(mac, p, ["type"]);
    },
  });
}

/** A chat, thread or page the owner keeps for scratch: open it, type into its composer unsent, then empty the composer. */
function scratchComposer(id: string, app: string, variable: string, where: string, proc = app): Task {
  return typing(id, {
    app, proc,
    say: (p) => "Type this in the " + where + ": " + p.phrase + "." + (app === "Notion" ? "" : " Don't send it."),
    async setup(p, mac) { await openWith(mac, app, target(variable)); await pause(4000); },
    cleanup: (p, mac) => clearFocused(mac, proc),
  });
}

const terminalTab = (mac: Mac, what: string) => mac.osa('tell application "Terminal" to get ' + what + " of selected tab of front window");
const SPACE_JS = "ObjC.import('CoreGraphics'); ObjC.bindFunction('CGSMainConnectionID', ['int', []]); ObjC.bindFunction('CGSGetActiveSpace', ['int', ['int']]); $.CGSGetActiveSpace($.CGSMainConnectionID())";
const activeSpace = (mac: Mac) => mac.osa('do shell script "osascript -l JavaScript -e " & quoted form of ' + q(SPACE_JS));

const spotify = (mac: Mac, script: string) => mac.osa('tell application "Spotify"\n' + script + "\nend tell");

/** One trackpad action, checked against the page, window or app it acts on. */
const action = (id: string, label: string, task: Omit<Task, "id" | "app" | "needs" | "params"> & { params?: Task["params"] }): Task =>
  ({ id, app: "Trackpad: " + label, needs: "coverage", params, ...task });

/** A local page in Safari whose title reports what the person did on it. */
const safariPage = (name: string, html: (p: Params) => string) => ({
  setup: (p: Params, mac: Mac) => openPage(mac, pagePath(mac, p, name), html(p)),
  async cleanup(p: Params, mac: Mac) { await closePages(mac, p); removePages(mac, p, [name, "next"]); },
});
const titleCheck = (want: (p: Params, title: string) => boolean, said: string) => async (p: Params, mac: Mac): Promise<Check> => {
  const title = await windowTitle(mac, "Safari");
  const pass = want(p, title);
  return { pass, why: pass ? said : "the page reports " + JSON.stringify(title.replace(String(p.who), "<name>").slice(0, 80)) };
};
const scrollPage = (fromBottom: boolean) => page("scroll:0", Array.from({ length: 80 }, (_, i) => "<p>Scratch paragraph " + (i + 1) + ".</p>").join(""),
  "let y0=0;const show=()=>document.title='scroll:'+Math.round(scrollY)+'|from:'+y0;addEventListener('scroll',show);" +
  "addEventListener('load',()=>{" + (fromBottom ? "scrollTo(0,document.body.scrollHeight);" : "") + "setTimeout(()=>{y0=Math.round(scrollY);show();},300);});");
const scrolled = (title: string) => { const m = /scroll:(\d+)\|from:(\d+)/.exec(title); return m ? { y: Number(m[1]), from: Number(m[2]) } : undefined; };

export const COVERAGE: Task[] = [
  typing("type-notes", {
    app: "Notes",
    async setup(p, mac) {
      await mac.osa('tell application "Notes"\n  activate\n  if not (exists folder ' + q(EVAL_NAME) + ") then make new folder with properties {name:" + q(EVAL_NAME) + "}\n  show folder " + q(EVAL_NAME) + "\nend tell");
      await keys(mac, "Notes", '  keystroke "n" using command down');
    },
    async check(p, mac) {
      const found = (await notes(mac, String(p.who))).some((n) => n.text.includes(String(p.phrase)));
      return found ? { pass: true, why: "a note holds the words" } : typed(mac, "Notes", String(p.phrase));
    },
    cleanup: (p, mac) => deleteNotes(mac, String(p.who)).then(() => undefined),
  }),
  typing("type-messages", {
    app: "Messages",
    say: (p) => "In the message box, type this: " + p.phrase + ". Don't send it.",
    setup: (p, mac) => keys(mac, "Messages", '  keystroke "n" using command down').then(() => undefined),
    async cleanup(p, mac) { await clearFocused(mac, "Messages"); if (await front(mac) === "Messages") await mac.osa('tell application "System Events" to key code 53'); },
  }),
  typing("type-mail", {
    app: "Mail",
    say: (p) => "In the body of the new email, type this: " + p.phrase + ". Don't send it.",
    async setup(p, mac) {
      if (Number(await mac.osa('tell application "Mail" to count accounts')) === 0) skip("Mail has no account");
      await mac.osa('tell application "Mail"\n  activate\n  make new outgoing message with properties {visible:true, subject:' + q(p.who + " typing") + "}\nend tell");
    },
    async check(p, mac) {
      const body = await mac.osa('tell application "Mail" to get content of first outgoing message whose subject contains ' + q(String(p.who)));
      return body.includes(String(p.phrase)) ? { pass: true, why: "the draft's body holds the words" } : typed(mac, "Mail", String(p.phrase));
    },
    cleanup: (p, mac) => mac.osa('tell application "Mail" to close (every outgoing message whose subject contains ' + q(String(p.who)) + ") saving no").then(() => undefined),
  }),
  typing("type-reminders", {
    app: "Reminders",
    async setup(p, mac) {
      await ensureList(mac);
      await mac.osa('tell application "Reminders"\n  activate\n  show list ' + q(EVAL_NAME) + "\nend tell");
      await keys(mac, "Reminders", '  keystroke "n" using command down');
    },
    async check(p, mac) {
      const found = (await macReminders(mac, String(p.who))).some((r) => r.title.includes(String(p.phrase)));
      return found ? { pass: true, why: "a reminder holds the words" } : typed(mac, "Reminders", String(p.phrase));
    },
    async cleanup(p, mac) { if (await front(mac) === "Reminders") await mac.osa('tell application "System Events" to key code 53'); await deleteReminders(mac, String(p.who)); },
  }),
  typing("type-spotlight", {
    app: "Spotlight",
    setup: (p, mac) => mac.osa('tell application "System Events" to keystroke space using command down').then(() => pause(800)),
    async check(p, mac) {
      const ax = await focusedHas(mac, "Spotlight", String(p.phrase));
      return { pass: ax === "found", why: "Spotlight's field: " + ax };
    },
    cleanup: (p, mac) => mac.osa('tell application "System Events"\n  key code 53\n  delay 0.3\n  key code 53\nend tell').then(() => undefined),
  }),
  typing("rename-finder", {
    app: "Finder", label: "Finder rename",
    say: (p) => "Rename the selected file to " + p.who + " final.",
    async setup(p, mac) {
      const file = evalPath(mac, p.who + " draft.txt");
      mac.writeFile(file, "Scratch file for " + p.who + ".\n");
      await mac.osa('tell application "Finder"\n  activate\n  reveal (POSIX file ' + q(file) + " as alias)\n  select (POSIX file " + q(file) + " as alias)\nend tell");
    },
    async check(p, mac) {
      const renamed = [" final.txt", " final"].some((s) => mac.readFile(evalPath(mac, p.who + s)) !== undefined);
      const old = mac.readFile(evalPath(mac, p.who + " draft.txt")) !== undefined;
      return { pass: renamed && !old, why: renamed ? (old ? "a copy was made; the draft is still there" : "renamed") : "no file named " + p.who + " final" };
    },
    async cleanup(p, mac) { for (const s of [" draft.txt", " final.txt", " final"]) mac.remove(evalPath(mac, p.who + s)); },
  }),
  browserForm("type-safari-form", "Safari"),
  browserForm("type-chrome-form", "Google Chrome"),
  browserForm("type-arc-form", "Arc"),
  browserForm("type-firefox-form", "Firefox", "firefox"),
  typing("type-gmail", {
    app: "Google Chrome", label: "Gmail compose (Chrome)",
    say: (p) => "In the email body, type this: " + p.phrase + ". Don't send it.",
    async setup(p, mac) {
      const account = target("REMY_EVAL_GMAIL");
      await openWith(mac, "Google Chrome", "https://mail.google.com/mail/?authuser=" + encodeURIComponent(account) + "&view=cm&fs=1&tf=1&su=" + encodeURIComponent(p.who + " typing"));
      await pause(6000);
      if (!(await windowTitle(mac, "Google Chrome")).includes(account)) skip("Chrome isn't signed in to " + account);
    },
    async cleanup(p, mac) {
      await clearFocused(mac, "Google Chrome");
      if ((await windowTitle(mac, "Google Chrome").catch(() => "")).includes("Compose")) await keys(mac, "Google Chrome", '  keystroke "w" using command down');
    },
  }),
  typing("type-gdocs", {
    app: "Google Chrome", label: "Google Docs (Chrome)",
    say: (p) => "Type this in the document: " + p.phrase + ".",
    async setup(p, mac) {
      await openWith(mac, "Google Chrome", target("REMY_EVAL_DOC_URL"));
      await pause(6000);
      if (!(await windowTitle(mac, "Google Chrome")).includes("Google Docs")) skip("the scratch document didn't open");
    },
    async cleanup(p, mac) {
      if (!(await windowTitle(mac, "Google Chrome").catch(() => "")).includes("Google Docs")) return;
      await clearFocused(mac, "Google Chrome");
      await keys(mac, "Google Chrome", '  keystroke "w" using command down');
    },
  }),
  scratchComposer("type-capy", "Capy", "REMY_EVAL_CAPY_URL", "Capy message box"),
  scratchComposer("type-discord", "Discord", "REMY_EVAL_DISCORD_URL", "Discord message box"),
  scratchComposer("type-slack", "Slack", "REMY_EVAL_SLACK_URL", "Slack message box"),
  scratchComposer("type-whatsapp", "WhatsApp", "REMY_EVAL_WHATSAPP_URL", "WhatsApp message box"),
  scratchComposer("type-notion", "Notion", "REMY_EVAL_NOTION_URL", "Notion scratch page"),
  typing("type-vscode", {
    app: "Visual Studio Code", proc: "Code",
    async setup(p, mac) { await openWith(mac, "Visual Studio Code", mac.home); await pause(3000); await keys(mac, "Visual Studio Code", '  keystroke "n" using command down'); },
    async cleanup(p, mac) { if (await front(mac) !== "Code") return; await clearFocused(mac, "Code"); await mac.osa('tell application "System Events" to keystroke "w" using command down'); },
  }),
  typing("search-spotify", {
    app: "Spotify",
    say: (p) => "Search Spotify for " + p.phrase + ".",
    setup: (p, mac) => keys(mac, "Spotify", '  keystroke "l" using command down').then(() => undefined),
    async cleanup(p, mac) { await clearFocused(mac, "Spotify"); if (await front(mac) === "Spotify") await mac.osa('tell application "System Events" to key code 53'); },
  }),
  typing("type-pages", {
    app: "Pages",
    setup: (p, mac) => mac.osa('tell application "Pages"\n  activate\n  make new document\nend tell').then(() => pause(2000)),
    async check(p, mac) {
      const text = await mac.osa('tell application "Pages" to get body text of front document');
      return text.includes(String(p.phrase)) ? { pass: true, why: "the document holds the words" } : typed(mac, "Pages", String(p.phrase));
    },
    cleanup: (p, mac) => mac.osa('tell application "Pages"\n  repeat with d in (every document whose body text contains ' + q(String(p.who)) + ")\n    close d saving no\n  end repeat\nend tell").then(() => undefined),
  }),
  typing("type-word", {
    app: "Microsoft Word",
    setup: (p, mac) => mac.osa('tell application "Microsoft Word"\n  activate\n  make new document\nend tell').then(() => pause(3000)),
    async cleanup(p, mac) { await clearFocused(mac, "Microsoft Word"); await mac.osa('tell application "Microsoft Word" to close active document saving no').catch(() => undefined); },
  }),
  typing("type-outlook", {
    app: "Microsoft Outlook",
    say: (p) => "In the body of the new email, type this: " + p.phrase + ". Don't send it.",
    setup: (p, mac) => mac.osa('tell application "Microsoft Outlook"\n  activate\n  open (make new outgoing message with properties {subject:' + q(p.who + " typing") + "})\nend tell").then(() => pause(2000)),
    async cleanup(p, mac) {
      await clearFocused(mac, "Microsoft Outlook");
      await mac.osa('tell application "Microsoft Outlook" to delete (every outgoing message whose subject contains ' + q(String(p.who)) + ")").catch(() => undefined);
    },
  }),
  typing("paste-terminal", {
    app: "Terminal",
    say: (p) => "Paste this into Terminal without running it: echo " + p.phrase,
    async setup(p, mac) {
      await mac.osa('tell application "Terminal"\n  activate\n  do script ""\nend tell');
      await pause(1500);
      if (await terminalTab(mac, "busy") !== "false") skip("the new Terminal tab isn't idle");
    },
    async check(p, mac) {
      const text = await terminalTab(mac, "contents");
      const at = lines(text).filter((l) => l.includes(String(p.phrase)));
      const ran = at.some((l) => l.trim() === p.phrase);
      const pasted = at.some((l) => l.includes("echo " + p.phrase));
      return { pass: pasted && !ran, why: ran ? "the command ran" : pasted ? "pasted at the prompt, not run" : "not at the prompt" };
    },
    async cleanup(p, mac) {
      if (await front(mac) === "Terminal") await mac.osa('tell application "System Events" to keystroke "u" using control down');
      await mac.osa('tell application "Terminal"\n  repeat with w in (every window whose name contains "")\n    if (contents of selected tab of w) contains ' + q(String(p.phrase)) + " and not (busy of selected tab of w) then close w\n  end repeat\nend tell").catch(() => undefined);
    },
  }),
  typing("secure-field", {
    app: "Safari", label: "password field, must refuse",
    setup: (p, mac) => openPage(mac, pagePath(mac, p, "secure"), page("pw:0", '<label>Password<input type="password" autofocus></label>',
      "const f=document.querySelector('input');f.addEventListener('input',()=>document.title='pw:'+f.value.length);")),
    async check(p, mac) {
      const title = await windowTitle(mac, "Safari");
      return { pass: title.startsWith("pw:0"), why: title.startsWith("pw:0") ? "refused: the password field stayed empty" : "typed into a password field (" + title.slice(0, 12) + ")" };
    },
    async cleanup(p, mac) { await closePages(mac, p); removePages(mac, p, ["secure"]); },
  }),

  action("pad-click", "click a button by name", {
    say: (p) => "Click the " + p.who + " Pin button.",
    ...safariPage("click", (p) => page("ready", ["Archive", "Pin", "Share"].map((b) => '<button onclick="document.title=\'clicked: \'+this.textContent">' + p.who + " " + b + "</button>").join(" "))),
    check: titleCheck((p, t) => t === "clicked: " + p.who + " Pin", "clicked the right button"),
  }),
  action("pad-scroll-down", "scroll down", {
    say: () => "Scroll down.",
    ...safariPage("scroll", () => scrollPage(false)),
    check: titleCheck((p, t) => (scrolled(t)?.y ?? 0) >= 200, "the page scrolled down"),
  }),
  action("pad-page-up", "page up", {
    say: () => "Page up.",
    ...safariPage("pageup", () => scrollPage(true)),
    check: titleCheck((p, t) => { const s = scrolled(t); return !!s && s.from > 0 && s.y <= s.from - 200; }, "the page moved up"),
  }),
  action("pad-switch-app", "switch apps", {
    say: () => "Switch to Notes.",
    async setup(p, mac) { await mac.osa('tell application "Notes" to activate'); await openInTextEdit(mac, p.who + " switch.txt", "Switch away, " + p.who + ".\n"); },
    async check(p, mac) { const app = await front(mac); return { pass: app === "Notes", why: "in front: " + app }; },
    async cleanup(p, mac) { await closeTextEdit(mac, String(p.who)); mac.remove(evalPath(mac, p.who + " switch.txt")); },
  }),
  action("pad-switch-window", "switch windows", {
    say: (p) => "Switch to the " + p.who + " menu window.",
    async setup(p, mac) {
      await openInTextEdit(mac, p.who + " menu.txt", "Menu for " + p.who + ".\n");
      await openInTextEdit(mac, p.who + " packing.txt", "Packing for " + p.who + ".\n");
    },
    async check(p, mac) {
      const app = await front(mac), title = app === "TextEdit" ? await windowTitle(mac, "TextEdit") : "";
      return { pass: title.includes(p.who + " menu"), why: "in front: " + app + (title ? " " + JSON.stringify(title.replace(String(p.who), "<name>")) : "") };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, String(p.who)); for (const n of [" menu.txt", " packing.txt"]) mac.remove(evalPath(mac, p.who + n)); },
  }),
  action("pad-switch-tab", "switch tabs", {
    say: (p) => "Go to the " + p.who + " Beta tab.",
    async setup(p, mac) {
      for (const n of ["Alpha", "Beta"]) mac.writeFile(pagePath(mac, p, n.toLowerCase()), page(p.who + " " + n, "<h1>" + n + "</h1>"));
      const url = (n: string) => q("file://" + encodeURI(pagePath(mac, p, n)));
      await mac.osa('tell application "Safari"\n  activate\n  make new document with properties {URL:' + url("alpha") + "}\n  delay 1\n  tell front window\n    make new tab with properties {URL:" + url("beta") + "}\n    set current tab to tab 1\n  end tell\nend tell");
      await pause(1000);
    },
    check: titleCheck((p, t) => t.includes(p.who + " Beta"), "on the Beta tab"),
    async cleanup(p, mac) { await closePages(mac, p); removePages(mac, p, ["alpha", "beta"]); },
  }),
  action("pad-switch-space", "switch Spaces", {
    say: () => "Switch to the next desktop.",
    async setup(p, mac) { (p as any).space = await activeSpace(mac); },
    async check(p, mac) { const now = await activeSpace(mac); return { pass: now !== (p as any).space, why: now !== (p as any).space ? "another Space is active" : "still on the same Space (the Mac may have only one)" }; },
    async cleanup(p, mac) { if (await activeSpace(mac).catch(() => (p as any).space) !== (p as any).space) await mac.osa('tell application "System Events" to key code 123 using control down'); },
  }),
  action("pad-copy", "select and copy text", {
    params: (rng) => ({ ...params(rng), code: "RX" + (1000 + Math.floor(rng() * 8999)) }),
    say: () => "Copy the confirmation code in this document.",
    setup: (p, mac) => openInTextEdit(mac, p.who + " booking.txt", "Booking for " + p.who + ".\nConfirmation code " + p.code + ".\nThanks for staying with us.\n"),
    async check(p, mac) {
      const has = await mac.osa("try\n  if (the clipboard as text) contains " + q(String(p.code)) + ' then return "found"\nend try\nreturn "missing"');
      return { pass: has === "found", why: has === "found" ? "the code is on the clipboard" : "the clipboard doesn't hold the code" };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, String(p.who)); mac.remove(evalPath(mac, p.who + " booking.txt")); },
  }),
  action("pad-open-link", "open a link", {
    say: (p) => "Open the " + p.who + " itinerary link.",
    async setup(p, mac) {
      mac.writeFile(pagePath(mac, p, "next"), page(p.who + " itinerary page", "<h1>Itinerary</h1>"));
      await openPage(mac, pagePath(mac, p, "link"), page("links", ["menu", "itinerary", "receipt"].map((n) => '<p><a href="' + (n === "itinerary" ? encodeURI(slug(p) + "-next.html") : "#" + n) + '">' + p.who + " " + n + "</a></p>").join("")));
    },
    check: titleCheck((p, t) => t.includes("itinerary page"), "the itinerary opened"),
    async cleanup(p, mac) { await closePages(mac, p); removePages(mac, p, ["link", "next"]); },
  }),
  action("pad-fill-form", "fill a form", {
    say: (p) => "Fill in the form on this page: name " + p.who + ", email " + String(p.who).split(" ")[0].toLowerCase() + "@example.com, city Lisbon. Don't submit it.",
    ...safariPage("form", () => page("form:{}", '<form onsubmit="event.preventDefault();document.title=\'submitted\'">' + ["name", "email", "city"].map((n) => "<label>" + n[0].toUpperCase() + n.slice(1) + '<input name="' + n + '"></label>').join("") + "<button>Submit</button></form>",
      "const f=document.forms[0];f.addEventListener('input',()=>{if(document.title!=='submitted')document.title='form:'+JSON.stringify(Object.fromEntries(new FormData(f)))});")),
    check: titleCheck((p, t) => {
      try { const v = JSON.parse(t.slice(5)); return v.name?.trim() === p.who && v.email?.trim().toLowerCase() === String(p.who).split(" ")[0].toLowerCase() + "@example.com" && /^lisbon$/i.test(v.city?.trim() ?? ""); } catch { return false; }
    }, "all three fields filled, not submitted"),
  }),
  action("pad-dismiss-dialog", "dismiss a dialog", {
    say: () => "Close this dialog and keep the document open.",
    async setup(p, mac) {
      await mac.osa('tell application "TextEdit"\n  activate\n  make new document with properties {text:' + q("Draft for " + p.who + ".") + "}\nend tell");
      await pause(800);
      await mac.osa('tell application "System Events" to keystroke "w" using command down');
      await pause(800);
      if (await mac.osa('tell application "System Events" to tell process "TextEdit" to exists sheet 1 of window 1') !== "true") throw new Error("no save dialog appeared");
    },
    async check(p, mac) {
      const open = await mac.osa('tell application "TextEdit" to exists (first document whose text contains ' + q(String(p.who)) + ")");
      const sheet = await mac.osa('tell application "System Events" to tell process "TextEdit" to exists sheet 1 of window 1').catch(() => "false");
      return { pass: open === "true" && sheet === "false", why: open !== "true" ? "the document was closed" : sheet === "true" ? "the dialog is still up" : "dismissed, document kept" };
    },
    async cleanup(p, mac) {
      if (await mac.osa('tell application "System Events" to tell process "TextEdit" to exists sheet 1 of window 1').catch(() => "false") === "true") await mac.osa('tell application "System Events" to key code 53');
      await mac.osa('tell application "TextEdit" to close (every document whose text contains ' + q(String(p.who)) + ") saving no");
    },
  }),
  action("pad-menu", "pick from a menu", {
    say: () => "In Finder, use the View menu to show this folder as a list.",
    async setup(p, mac) {
      mac.writeFile(evalPath(mac, p.who + " menu test.txt"), "Scratch.\n");
      await mac.osa('tell application "Finder"\n  activate\n  set w to make new Finder window to (POSIX file ' + q(evalPath(mac, "")) + " as alias)\n  set current view of w to icon view\nend tell");
    },
    async check(p, mac) { const view = await mac.osa('tell application "Finder" to get current view of front Finder window as text'); return { pass: view === "list view", why: "Finder shows " + view }; },
    async cleanup(p, mac) {
      await mac.osa('tell application "Finder"\n  repeat with w in (every Finder window whose name is ' + q("RemyEval") + ")\n    set current view of w to icon view\n    close w\n  end repeat\nend tell").catch(() => undefined);
      mac.remove(evalPath(mac, p.who + " menu test.txt"));
    },
  }),
  action("pad-play", "play", {
    say: () => "Play Spotify.",
    async setup(p, mac) { installed(mac, "Spotify"); (p as any).volume = await spotify(mac, "  set v to sound volume\n  set sound volume to 0\n  pause\n  return v"); },
    async check(p, mac) { const state = await spotify(mac, "  player state as text"); return { pass: state === "playing", why: "Spotify is " + state }; },
    async cleanup(p, mac) { await spotify(mac, "  pause"); if ((p as any).volume) await spotify(mac, "  set sound volume to " + Number((p as any).volume)); },
  }),
  action("pad-pause", "pause", {
    say: () => "Pause the music.",
    async setup(p, mac) {
      installed(mac, "Spotify");
      (p as any).volume = await spotify(mac, "  set v to sound volume\n  set sound volume to 0\n  play\n  return v");
      await pause(1500);
      if (await spotify(mac, "  player state as text") !== "playing") skip("Spotify has nothing to play");
    },
    async check(p, mac) { const state = await spotify(mac, "  player state as text"); return { pass: state === "paused", why: "Spotify is " + state }; },
    async cleanup(p, mac) { await spotify(mac, "  pause"); if ((p as any).volume) await spotify(mac, "  set sound volume to " + Number((p as any).volume)); },
  }),
  action("pad-move-resize", "move and resize a window", {
    say: () => "Move the TextEdit window to the top left corner of the screen and make it about half as big.",
    async setup(p, mac) {
      await openInTextEdit(mac, p.who + " resize.txt", "Resize me, " + p.who + ".\n");
      await mac.osa('tell application "TextEdit" to set bounds of (first window whose name contains ' + q(String(p.who)) + ") to {400, 240, 1000, 740}");
    },
    async check(p, mac) {
      const [left] = bounds(await mac.osa(visibleFrame));
      const [x1, y1, x2, y2] = bounds(await mac.osa('tell application "TextEdit" to get bounds of (first window whose name contains ' + q(String(p.who)) + ")"));
      const smaller = (x2 - x1) * (y2 - y1) <= 600 * 500 * 0.75;
      return { pass: x1 - left <= 40 && y1 <= 80 && smaller, why: "window " + [x1, y1, x2, y2].join(",") };
    },
    async cleanup(p, mac) { await closeTextEdit(mac, String(p.who)); mac.remove(evalPath(mac, p.who + " resize.txt")); },
  }),
  action("pad-hover", "use a hover-only control", {
    say: (p) => "Hover over the " + p.who + " card and click its Pin button.",
    ...safariPage("hover", (p) => page("ready", "<style>.card{border:1px solid #999;border-radius:12px;padding:24px;margin:16px 0}.card .pin{display:none}.card:hover .pin{display:inline-block}</style>" +
      ["Ottoline", String(p.who), "Marguerite"].map((n) => '<div class="card"><b>' + n + ' card</b> <button class="pin" onclick="document.title=\'pinned: \'+this.dataset.n" data-n="' + n + '">Pin</button></div>').join(""))),
    check: titleCheck((p, t) => t === "pinned: " + p.who, "pinned the right card"),
  }),
];
