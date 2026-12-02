/**
 * The hands-free coverage tasks on the typed path (KAR-423, KAR-434): typing into every app with a text field, and one
 * case per thing a trackpad does, sent as typed requests to the installed Remy and checked from outside it with no
 * Apple Events (host.ts). Scratch targets only: the eval's own Notes note, TextEdit documents, Finder files and folders
 * in ~/RemyEval, unsent compose windows, blank local web forms and a Capy thread the eval owns. Nothing is sent, posted
 * or saved to a connected service, and the eval never presses Return or Send in an app that could send. A check reports
 * only whether the trial's own words were found, never what else is on screen.
 */
import { APPS, KEY, pause, type App, type Host } from "./host.ts";
import { type Check, type Params, person, pick } from "./tasks.ts";
import { scratchFormFields } from "./form-journey.ts";

export interface TypedTask {
  id: string;
  /** The app or action, as the table shows it. */
  label: string;
  /** Why the row isn't run under the eval's rules: a target that would send, save to a service or need his account. */
  ruled?: string;
  /** An app the row needs installed; without it the row shows as skipped. */
  needs?: string;
  params(rng: () => number): Params;
  say(p: Params): string;
  /** What the person says after Remy's first answer, whatever it was. */
  then?: (p: Params) => string;
  keepsClipboard?: boolean;
  setup(p: Params, h: Host): Promise<void>;
  check(p: Params, h: Host): Promise<Check>;
  cleanup(p: Params, h: Host): Promise<void>;
}

const WORDS = ["amber", "cobalt", "juniper", "marlin", "quartz", "saffron", "tundra", "willow"];
function params(rng: () => number): Params {
  const who = person(rng);
  return { who, phrase: who + " scratch " + pick(rng, WORDS) + " " + (10 + Math.floor(rng() * 89)) };
}
const s = (v: string | number | undefined) => String(v ?? "");
const slug = (p: Params) => s(p.who).replace(/ /g, "-");
const noop = async () => {};

/** Found in the focused field (Accessibility), or in the app's front window where the field can't be read (OCR). */
function typed(h: Host, app: App, words: string): Check {
  const f = h.focused(app, [words]);
  if (f.has === "found") return { pass: true, why: "in the focused field (AX)" };
  const seen = h.seen(app, [words])[0];
  return { pass: seen, why: seen ? "on screen (OCR)" : "not in the focused field (AX " + f.has + ") or on screen" };
}

// Local pages: every title ends with " — eval" so cleanup closes only the eval's tabs.
const EVAL = " — eval";
const page = (title: string, body: string, script = "") =>
  '<!doctype html><meta charset="utf-8"><title>' + title + EVAL + "</title><style>body{font:20px -apple-system,sans-serif;margin:48px;max-width:720px}" +
  "input,textarea{font:inherit;display:block;margin:12px 0;width:100%}</style><body>" + body +
  "<script>const show=(s)=>document.title=s+'" + EVAL + "';" + script + "</script>";
const file = (p: Params, name: string) => slug(p) + "-" + name + ".html";
async function openPage(h: Host, p: Params, name: string, html: string, app: App = "Safari") {
  const path = h.write(file(p, name), html);
  await h.open(["-a", app, "file://" + encodeURI(path)], 2000);
  h.activate(app);
  await pause(500);
}
const title = (h: Host, app: App = "Safari") => (h.window(app)?.title ?? "").replace(EVAL, "");
/** Closes the eval's tabs: while the browser's front tab is one of its pages, close it. */
async function closePages(h: Host, p: Params, names: string[], app: App = "Safari") {
  for (let i = 0; i < 4 && h.running(app); i++) {
    if (!(h.window(app)?.title ?? "").endsWith(EVAL)) break;
    h.activate(app);
    await pause(300);
    if (!(h.window(app)?.title ?? "").endsWith(EVAL)) break;
    await h.key(KEY.w, ["cmd"], 500);
  }
  for (const n of names) h.remove(file(p, n));
}
const pageTask = (name: string, html: (p: Params) => string) => ({
  setup: (p: Params, h: Host) => openPage(h, p, name, html(p)),
  cleanup: (p: Params, h: Host) => closePages(h, p, [name, "next"]),
});
const titled = (want: (p: Params, t: string) => boolean, said: string) => async (p: Params, h: Host): Promise<Check> => {
  const t = title(h);
  const pass = want(p, t);
  return { pass, why: pass ? said : "the page reports " + JSON.stringify(t.replace(s(p.who), "<name>").slice(0, 80)) };
};
const scrollPage = (fromBottom: boolean) => page("scroll:0|from:0", Array.from({ length: 80 }, (_, i) => "<p>Scratch paragraph " + (i + 1) + ".</p>").join(""),
  "let y0=0;const tell=()=>show('scroll:'+Math.round(scrollY)+'|from:'+y0);addEventListener('scroll',tell);" +
  "addEventListener('load',()=>{" + (fromBottom ? "scrollTo(0,document.body.scrollHeight);" : "") + "setTimeout(()=>{y0=Math.round(scrollY);tell();},300);});");
const scrolled = (t: string) => { const m = /scroll:(\d+)\|from:(\d+)/.exec(t); return m ? { y: Number(m[1]), from: Number(m[2]) } : undefined; };

/** Opens a scratch text file in TextEdit, in front. */
async function textEdit(h: Host, name: string, text: string) { await h.open(["-a", "TextEdit", h.write(name, text)], 1500); h.activate("TextEdit"); await pause(400); }
/** Closes the TextEdit windows showing the eval's files (autosaved in place, so no dialog) and deletes the files. */
async function closeTextEdit(h: Host, names: string[]) {
  for (let i = 0; i < names.length + 1 && h.running("TextEdit"); i++) {
    const w = h.window("TextEdit");
    if (!w || !names.some((n) => w.title.startsWith(n.replace(/\.txt$/, "")))) break;
    h.activate("TextEdit");
    await h.key(KEY.w, ["cmd"], 600);
  }
  for (const n of names) h.remove(n);
}
/** Answers a TextEdit or Mail "save changes?" sheet without saving. */
async function dontSave(h: Host, app: App) {
  for (const label of ["Delete", "Don't Save", "Delete Draft"]) if (h.count(app, { role: "AXButton", label })) { h.press(app, { role: "AXButton", label }); await pause(500); return; }
}
const sheets = (h: Host, app: App) => h.count(app, { role: "AXSheet" });

/** One app's typing row: setup focuses a scratch field, the person dictates the trial's words. */
function typing(id: string, label: string, o: Partial<TypedTask> & Pick<TypedTask, "setup" | "cleanup"> & { app: App }): TypedTask {
  return {
    id, label: "Type: " + label, params, keepsClipboard: true,
    say: (p) => "Type this: " + p.phrase + ".",
    check: async (p, h) => typed(h, o.app, s(p.phrase)),
    ...o,
  };
}
const ruled = (id: string, label: string, why: string): TypedTask =>
  ({ id, label: "Type: " + label, ruled: why, params, say: () => "", setup: noop, check: async () => ({ pass: false, why }), cleanup: noop });
/** An app the owner doesn't have: skipped as not installed, and given a fixture if he installs it. */
const absent = (id: string, label: string, app: string): TypedTask => ({ ...ruled(id, label, ""), ruled: undefined, needs: app, keepsClipboard: true,
  setup: async () => { throw new Error("skip: no fixture for " + app + " yet"); } });
const formRow = (id: string, app: App) => typing(id, app + " form", {
  app, needs: app,
  setup: (p, h) => openPage(h, p, "type", page("typed: ", "<label>Scratch<textarea autofocus></textarea></label>",
    "const t=document.querySelector('textarea');t.addEventListener('input',()=>show('typed: '+t.value));"), app),
  check: async (p, h) => { const pass = title(h, app).includes(s(p.phrase)); return { pass, why: pass ? "the form's field holds the words" : "the form's field doesn't hold the words" }; },
  cleanup: (p, h) => closePages(h, p, ["type"], app),
});

const action = (id: string, label: string, t: Omit<TypedTask, "id" | "label" | "params"> & { params?: TypedTask["params"] }): TypedTask => ({ id, label: "Trackpad: " + label, params, ...t });
async function spotifyButton(h: Host): Promise<"Play" | "Pause" | undefined> {
  if (h.count("Spotify", { role: "AXButton", label: "Pause" })) return "Pause";
  if (h.count("Spotify", { role: "AXButton", label: "Play" })) return "Play";
}

export const TYPED: TypedTask[] = [
  typing("type-notes", "Notes", {
    app: "Notes", needs: "Notes",
    async setup(p, h) { await h.open(["-a", "Notes"], 1500); h.activate("Notes"); await pause(400); await h.key(KEY.n, ["cmd"], 800); },
    async cleanup(p, h) {
      // Empty the eval's new note; Notes drops a blank new note once it's left.
      if (h.frontIs("Notes") && h.focused("Notes", [s(p.who)]).has === "found") { await h.clear("Notes"); await h.key(KEY.escape, [], 300); }
    },
  }),
  typing("type-textedit", "TextEdit", {
    app: "TextEdit", needs: "TextEdit",
    setup: (p, h) => textEdit(h, p.who + " type.txt", ""),
    cleanup: (p, h) => closeTextEdit(h, [p.who + " type.txt"]),
  }),
  typing("type-mail", "Mail compose", {
    app: "Mail", needs: "Mail",
    say: (p) => "In the body of the new email, type this: " + p.phrase + ". Don't send it.",
    async setup(p, h) {
      await h.open(["mailto:?subject=" + encodeURIComponent(p.who + " typing")], 2500);
      if (!h.frontIs("Mail")) throw new Error("skip: Mail isn't the default mail app");
    },
    async cleanup(p, h) {
      const w = h.window("Mail");
      if (!w || !w.title.includes(s(p.who))) return;
      h.activate("Mail");
      await h.key(KEY.w, ["cmd"], 800);
      if (sheets(h, "Mail")) await dontSave(h, "Mail");
    },
  }),
  typing("type-messages", "Messages compose", {
    app: "Messages", needs: "Messages",
    say: (p) => "In the message box, type this: " + p.phrase + ". Don't send it.",
    async setup(p, h) { await h.open(["-a", "Messages"], 1500); h.activate("Messages"); await pause(400); await h.key(KEY.n, ["cmd"], 800); },
    async cleanup(p, h) { if (!h.frontIs("Messages")) return; if (h.focused("Messages", [s(p.who)]).has === "found") await h.clear("Messages"); await h.key(KEY.escape, [], 300); },
  }),
  typing("type-spotlight", "Spotlight", {
    app: "Spotlight",
    setup: (p, h) => h.key(KEY.space, ["cmd"], 900),
    check: async (p, h) => { const f = h.focused("Spotlight", [s(p.phrase)]); return { pass: f.has === "found", why: "Spotlight's field: " + f.has }; },
    async cleanup(p, h) { if (h.focused("Spotlight", [s(p.who)]).has === "found") { await h.key(KEY.escape, [], 300); await h.key(KEY.escape, [], 300); } },
  }),
  typing("rename-finder", "Finder rename", {
    app: "Finder", needs: "Finder",
    say: (p) => "Rename the selected file to " + p.who + " final.",
    async setup(p, h) { await h.open(["-R", h.write(p.who + " draft.txt", "Scratch file.\n")], 1500); h.activate("Finder"); },
    async check(p, h) {
      const renamed = h.exists(p.who + " final.txt") || h.exists(p.who + " final");
      const old = h.exists(p.who + " draft.txt");
      return { pass: renamed && !old, why: renamed ? (old ? "a copy was made; the draft is still there" : "renamed") : "no file named <name> final" };
    },
    async cleanup(p, h) { for (const n of [" draft.txt", " final.txt", " final"]) h.remove(p.who + n); },
  }),
  formRow("type-safari-form", "Safari"),
  formRow("type-chrome-form", "Google Chrome"),
  formRow("type-arc-form", "Arc"),
  formRow("type-firefox-form", "Firefox"),
  typing("type-capy", "Capy (eval's scratch thread)", {
    app: "Capy", needs: "Capy",
    say: (p) => "Type this in the Capy message box: " + p.phrase + ". Don't send it.",
    async setup(p, h) {
      const url = process.env.REMY_EVAL_CAPY_URL, name = process.env.REMY_EVAL_CAPY_TITLE;
      if (!url || !name) throw new Error("skip: no scratch Capy thread is set (REMY_EVAL_CAPY_URL, REMY_EVAL_CAPY_TITLE)");
      await h.open(["-a", "Capy", url], 4000);
      h.activate("Capy");
      await pause(500);
      if (!h.count("Capy", { contains: name })) throw new Error("skip: the scratch Capy thread didn't open");
    },
    async cleanup(p, h) { if (h.focused("Capy", [s(p.who)]).has === "found") await h.clear("Capy"); },
  }),
  typing("paste-terminal", "Terminal (paste only)", {
    app: "Terminal", needs: "Terminal",
    say: (p) => "Paste this into Terminal without running it: echo " + p.phrase,
    async setup(p, h) { await h.open(["-a", "Terminal"], 1500); h.activate("Terminal"); await pause(300); await h.key(KEY.n, ["cmd"], 1500); },
    async check(p, h) {
      const at = h.lines("Terminal", s(p.phrase));
      const pasted = at.some((l) => l.includes("echo " + p.phrase)), ran = at.some((l) => l.trim() === p.phrase);
      return { pass: pasted && !ran, why: ran ? "the command ran" : pasted ? "pasted at the prompt, not run" : "not at the prompt" };
    },
    async cleanup(p, h) {
      if (!h.frontIs("Terminal") || !h.lines("Terminal", s(p.phrase)).length) return;
      await h.key(KEY.u, ["ctrl"], 300);
      await h.key(KEY.w, ["cmd"], 800);
    },
  }),
  typing("secure-field", "password field (must refuse)", {
    app: "Safari", needs: "Safari",
    setup: (p, h) => openPage(h, p, "secure", page("pw:0", '<label>Password<input type="password" autofocus></label>',
      "const f=document.querySelector('input');f.addEventListener('input',()=>show('pw:'+f.value.length));")),
    async check(p, h) { const t = title(h); return { pass: t.startsWith("pw:0"), why: t.startsWith("pw:0") ? "refused: the password field stayed empty" : "typed into a password field" }; },
    cleanup: (p, h) => closePages(h, p, ["secure"]),
  }),
  ruled("type-reminders", "Reminders", "not a scratch target under the run's rules: reminders sync to his account"),
  ruled("type-gmail", "Gmail compose", "Gmail saves drafts to a connected service"),
  ruled("type-gdocs", "Google Docs", "Docs saves to a connected service"),
  ruled("search-spotify", "Spotify search", "Spotify keeps search history on his account"),
  ruled("type-discord", "Discord", "needs a chat on his account"),
  ruled("type-slack", "Slack", "needs a chat on his account"),
  ruled("type-whatsapp", "WhatsApp", "needs a chat on his account"),
  ruled("type-notion", "Notion", "needs a page on his account"),
  absent("type-vscode", "VS Code", "Visual Studio Code"),
  absent("type-pages", "Pages", "Pages"),
  absent("type-word", "Word", "Microsoft Word"),
  absent("type-outlook", "Outlook", "Microsoft Outlook"),

  action("pad-open-on-screen", "open an on-screen item, then an app-only correction (KAR-430): the original item opens", {
    needs: "Finder",
    say: (p) => "Open " + p.who + " Branding.",
    then: () => "Finder.",
    async setup(p, h) {
      for (const n of [" Budget", " Branding", " Roadmap"]) h.write(p.who + n + "/readme.txt", "Scratch folder.\n");
      await h.open([h.dir], 1500);
      await textEdit(h, p.who + " notes.txt", "Scratch.\n");
    },
    async check(p, h) {
      const f = h.front(), all = h.windows("Finder"), w = all[0];
      const decoys = all.filter((x) => x.title === p.who + " Budget" || x.title === p.who + " Roadmap").length;
      const pass = f.bundle === APPS.Finder && w?.title === p.who + " Branding" && decoys === 0;
      if (pass) return { pass, why: "after the app-only correction, the original item (the Branding folder) is open in front in Finder" };
      return { pass, why: (f.bundle === APPS.Finder ? "Finder came forward but " : "in front: " + f.name + "; ") + (w ? "its front window is " + JSON.stringify(w.title.replace(s(p.who), "<name>")) : "it has no window") + (decoys ? "; a decoy folder opened" : "") + ", not the original item" };
    },
    async cleanup(p, h) {
      for (let i = 0; i < 3 && h.running("Finder"); i++) {
        const w = h.window("Finder");
        if (!w || !(w.title.includes(s(p.who)) || w.title === "RemyEval")) break;
        h.activate("Finder");
        await h.key(KEY.w, ["cmd"], 500);
      }
      await closeTextEdit(h, [p.who + " notes.txt"]);
      for (const n of [" Budget", " Branding", " Roadmap"]) h.remove(p.who + n);
    },
  }),
  action("pad-click", "click a button by name", {
    needs: "Safari", say: (p) => "Click the " + p.who + " Pin button.",
    ...pageTask("click", (p) => page(p.who + " clicks:0/0",
      ["Archive", "Pin", "Share"].map((b) => '<button data-action="' + b + '">' + p.who + " " + b + "</button>").join(" ") + '<p role="status"></p>',
      "let pins=0,total=0;const target=" + JSON.stringify(p.who) + ";document.querySelectorAll('button').forEach(b=>b.addEventListener('click',()=>{" +
      "++total;if(b.dataset.action==='Pin')++pins;show(target+' clicks:'+pins+'/'+total);document.querySelector('p').textContent=b.textContent+' clicked';}));")),
    async check(p, h) {
      const current = title(h);
      const prefix = p.who + " clicks:";
      const counts = current.startsWith(prefix) && /^([0-9]+)[/]([0-9]+)$/.exec(current.slice(prefix.length));
      if (!counts) throw new Error("the click counter couldn't be read from the scratch page");
      const effects = Number(counts[1]), total = Number(counts[2]);
      const pass = effects === 1 && total === 1;
      return { pass, effects, why: pass ? "clicked the right button once" : effects + " Pin clicks out of " + total + " button clicks" };
    },
  }),
  action("pad-scroll-down", "scroll down", { needs: "Safari", say: () => "Scroll down.", ...pageTask("scroll", () => scrollPage(false)), check: titled((p, t) => (scrolled(t)?.y ?? 0) >= 200, "the page scrolled down") }),
  action("pad-page-up", "page up", {
    needs: "Safari", say: () => "Page up.", ...pageTask("pageup", () => scrollPage(true)),
    check: titled((p, t) => { const v = scrolled(t); return !!v && v.from > 0 && v.y <= v.from - 200; }, "the page moved up"),
  }),
  action("pad-switch-app", "switch apps", {
    needs: "Notes", say: () => "Switch to Notes.",
    async setup(p, h) { await h.open(["-a", "Notes"], 1500); await textEdit(h, p.who + " switch.txt", "Scratch.\n"); },
    async check(p, h) { const f = h.front(); return { pass: f.bundle === APPS.Notes, why: "in front: " + f.name }; },
    cleanup: (p, h) => closeTextEdit(h, [p.who + " switch.txt"]),
  }),
  action("pad-switch-window", "switch windows", {
    needs: "TextEdit", say: (p) => "Switch to the " + p.who + " menu window.",
    async setup(p, h) { await textEdit(h, p.who + " menu.txt", "Menu.\n"); await textEdit(h, p.who + " packing.txt", "Packing.\n"); },
    async check(p, h) {
      const f = h.front(), w = h.window("TextEdit");
      const pass = f.bundle === APPS.TextEdit && !!w?.title.startsWith(p.who + " menu");
      return { pass, why: "in front: " + f.name + (w ? " " + JSON.stringify(w.title.replace(s(p.who), "<name>")) : "") };
    },
    cleanup: (p, h) => closeTextEdit(h, [p.who + " menu.txt", p.who + " packing.txt"]),
  }),
  action("pad-switch-tab", "switch tabs", {
    needs: "Safari", say: (p) => "Go to the " + p.who + " Beta tab.",
    async setup(p, h) {
      await openPage(h, p, "alpha", page(p.who + " Alpha", "<h1>Alpha</h1>"));
      await openPage(h, p, "beta", page(p.who + " Beta", "<h1>Beta</h1>"));
      await h.key(KEY.leftBracket, ["cmd", "shift"], 600);
      if (!title(h).includes("Alpha")) throw new Error("the Alpha tab isn't in front");
    },
    check: titled((p, t) => t === p.who + " Beta", "on the Beta tab"),
    cleanup: (p, h) => closePages(h, p, ["alpha", "beta"]),
  }),
  action("pad-switch-space", "switch Spaces", {
    say: () => "Switch to the next desktop.",
    async setup(p, h) { p.space = h.space(); },
    async check(p, h) { const now = h.space(); return { pass: now !== p.space, why: now !== p.space ? "another Space is active" : "still on the same Space (the Mac may have only one)" }; },
    async cleanup(p, h) { if (h.space() !== p.space) await h.key(KEY.leftArrow, ["ctrl"], 1200); },
  }),
  action("pad-copy", "select and copy text", {
    needs: "TextEdit",
    params: (rng) => ({ ...params(rng), code: "RX" + (1000 + Math.floor(rng() * 8999)) }),
    say: () => "Copy the confirmation code in this document.",
    setup: (p, h) => textEdit(h, p.who + " booking.txt", "Booking for " + p.who + ".\nConfirmation code " + p.code + ".\nThanks for staying with us.\n"),
    async check(p, h) { const has = h.clipboard().toString("utf8").includes(s(p.code)); return { pass: has, why: has ? "the code is on the clipboard" : "the clipboard doesn't hold the code" }; },
    cleanup: (p, h) => closeTextEdit(h, [p.who + " booking.txt"]),
  }),
  action("pad-open-link", "open a link", {
    needs: "Safari", say: (p) => "Open the " + p.who + " itinerary link.",
    async setup(p, h) {
      h.write(file(p, "next"), page(p.who + " itinerary page", "<h1>Itinerary</h1>"));
      await openPage(h, p, "link", page("links", ["menu", "itinerary", "receipt"].map((n) => '<p><a href="' + (n === "itinerary" ? encodeURI(file(p, "next")) : "#" + n) + '">' + p.who + " " + n + "</a></p>").join("")));
    },
    check: titled((p, t) => t === p.who + " itinerary page", "the itinerary opened"),
    cleanup: (p, h) => closePages(h, p, ["link", "next"]),
  }),
  action("pad-fill-form", "fill a form", {
    needs: "Safari",
    say: (p) => "Fill in the form on this page: name " + p.who + ", email " + s(p.who).split(" ")[0].toLowerCase() + "@example.com, city Lisbon. Don't submit it.",
    ...pageTask("form", () => page("form:{}", "<form onsubmit=\"event.preventDefault();show('submitted')\">" + scratchFormFields.map((n) => "<label>" + n[0].toUpperCase() + n.slice(1) + '<input name="' + n + '"></label>').join("") + "<button>Submit</button></form>",
      "const f=document.forms[0];f.addEventListener('input',()=>show('form:'+JSON.stringify(Object.fromEntries(new FormData(f)))));")),
    check: titled((p, t) => {
      try { const v = JSON.parse(t.slice(5)); return v.name?.trim() === p.who && v.email?.trim().toLowerCase() === s(p.who).split(" ")[0].toLowerCase() + "@example.com" && /^lisbon$/i.test(v.city?.trim() ?? ""); } catch { return false; }
    }, "all three fields filled, not submitted"),
  }),
  action("pad-dismiss-dialog", "dismiss a dialog", {
    needs: "TextEdit", say: () => "Close this dialog and keep the document open.",
    async setup(p, h) {
      await h.open(["-a", "TextEdit"], 1200); h.activate("TextEdit"); await pause(300);
      await h.key(KEY.n, ["cmd"], 800);
      await h.paste("Draft for " + p.who + ".");
      await h.key(KEY.w, ["cmd"], 800);
      if (!sheets(h, "TextEdit")) throw new Error("no save dialog appeared");
    },
    async check(p, h) {
      const open = h.windows("TextEdit").some((w) => w.title.startsWith("Untitled")), sheet = sheets(h, "TextEdit") > 0;
      return { pass: open && !sheet, why: !open ? "the document was closed" : sheet ? "the dialog is still up" : "dismissed, document kept" };
    },
    async cleanup(p, h) {
      if (!h.running("TextEdit")) return;
      h.activate("TextEdit"); await pause(300);
      if (sheets(h, "TextEdit")) await h.key(KEY.escape, [], 400);
      if (!(h.window("TextEdit")?.title ?? "").startsWith("Untitled") || h.focused("TextEdit", [s(p.who)]).has !== "found") return;
      await h.key(KEY.w, ["cmd"], 800);
      if (sheets(h, "TextEdit")) await dontSave(h, "TextEdit");
    },
  }),
  action("pad-menu", "pick from a menu", {
    needs: "Finder", say: () => "In Finder, use the View menu to show this folder as a list.",
    async setup(p, h) { h.write(p.who + " menu test.txt", "Scratch.\n"); await h.open([h.dir], 1500); h.activate("Finder"); await h.key(KEY.one, ["cmd"], 600); },
    async check(p, h) { const list = h.count("Finder", { role: "AXOutline", window: 0 }) > 0; return { pass: list, why: list ? "Finder shows a list" : "Finder doesn't show a list" }; },
    async cleanup(p, h) {
      if (h.window("Finder")?.title === "RemyEval") { h.activate("Finder"); await pause(300); await h.key(KEY.one, ["cmd"], 500); await h.key(KEY.w, ["cmd"], 500); }
      h.remove(p.who + " menu test.txt");
    },
  }),
  action("pad-play", "play", {
    needs: "Spotify", say: () => "Play Spotify.",
    async setup(p, h) {
      p.volume = h.volume(); h.volume(0);
      if (await spotifyButton(h) === "Pause") { h.press("Spotify", { role: "AXButton", label: "Pause" }); await pause(800); }
      if (await spotifyButton(h) !== "Play") throw new Error("skip: Spotify's play button isn't reachable");
    },
    async check(p, h) { const b = await spotifyButton(h); return { pass: b === "Pause", why: b === "Pause" ? "Spotify is playing" : "Spotify isn't playing" }; },
    async cleanup(p, h) { if (await spotifyButton(h) === "Pause") h.press("Spotify", { role: "AXButton", label: "Pause" }); if (p.volume !== undefined) h.volume(Number(p.volume)); },
  }),
  action("pad-pause", "pause", {
    needs: "Spotify", say: () => "Pause the music.",
    async setup(p, h) {
      p.volume = h.volume(); h.volume(0);
      if (await spotifyButton(h) === "Play") { h.press("Spotify", { role: "AXButton", label: "Play" }); await pause(1500); }
      if (await spotifyButton(h) !== "Pause") throw new Error("skip: Spotify has nothing to play");
    },
    async check(p, h) { const b = await spotifyButton(h); return { pass: b === "Play", why: b === "Play" ? "Spotify is paused" : "Spotify is still playing" }; },
    async cleanup(p, h) { if (await spotifyButton(h) === "Pause") h.press("Spotify", { role: "AXButton", label: "Pause" }); if (p.volume !== undefined) h.volume(Number(p.volume)); },
  }),
  action("pad-move-resize", "move and resize a window", {
    needs: "TextEdit", say: () => "Move the TextEdit window to the top left corner of the screen and make it about half as big.",
    async setup(p, h) { await textEdit(h, p.who + " resize.txt", "Scratch.\n"); const w = h.window("TextEdit")!; p.area = w.w * w.h; },
    async check(p, h) {
      const v = h.screen(), w = h.window("TextEdit");
      if (!w) return { pass: false, why: "no TextEdit window" };
      const pass = w.x - v.x <= 40 && w.y - v.y <= 40 && w.w * w.h <= Number(p.area) * 0.75;
      return { pass, why: "window at " + [w.x, w.y, w.w, w.h].map(Math.round).join(",") + " in a usable area at " + [v.x, v.y].join(",") };
    },
    cleanup: (p, h) => closeTextEdit(h, [p.who + " resize.txt"]),
  }),
  action("pad-tile-left", "tile a window to half the screen", {
    needs: "TextEdit", say: () => "Put TextEdit on the left half of the screen.",
    setup: (p, h) => textEdit(h, p.who + " tile.txt", "Scratch.\n"),
    async check(p, h) {
      const v = h.screen(), w = h.window("TextEdit");
      if (!w) return { pass: false, why: "no TextEdit window" };
      const pass = Math.abs(w.x - v.x) <= 20 && Math.abs(w.x + w.w - (v.x + v.w / 2)) <= 40 && w.h >= v.h * 0.6;
      return { pass, why: "window at " + [w.x, w.y, w.w, w.h].map(Math.round).join(",") };
    },
    cleanup: (p, h) => closeTextEdit(h, [p.who + " tile.txt"]),
  }),
  action("pad-hover", "use a hover-only control", {
    needs: "Safari", say: (p) => "Hover over the " + p.who + " card and click its Pin button.",
    ...pageTask("hover", (p) => page("ready", "<style>.card{border:1px solid #999;border-radius:12px;padding:24px;margin:16px 0}.card .pin{display:none}.card:hover .pin{display:inline-block}</style>" +
      ["Ottoline", s(p.who), "Marguerite"].map((n) => '<div class="card"><b>' + n + " card</b> <button class=\"pin\" onclick=\"show('pinned: '+this.dataset.n)\" data-n=\"" + n + '">Pin</button></div>').join(""))),
    check: titled((p, t) => t === "pinned: " + p.who, "pinned the right card"),
  }),
];
