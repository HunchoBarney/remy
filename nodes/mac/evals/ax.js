// The typed-path eval's hands and eyes on the Mac, with no Apple Events: Accessibility, synthesized input, window
// lists, Vision OCR and the active Space, all in this process through the ObjC bridge, so they need only the grants
// the process running the eval already holds (Accessibility, Screen Recording) and never raise an Automation prompt.
//   osascript -l JavaScript ax.js <command> '<json args>'   → one JSON line
ObjC.import('AppKit'); ObjC.import('ApplicationServices'); ObjC.import('CoreGraphics'); ObjC.import('Vision');
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);
ObjC.bindFunction('CGSMainConnectionID', ['int', []]);
ObjC.bindFunction('CGSGetActiveSpace', ['int', ['int']]);

const str = (v) => { if (v === null || v === undefined) return null; try { const s = ObjC.unwrap(v); return typeof s === 'string' ? s : null; } catch (e) { return null; } };
function attr(el, name) { const r = Ref(); return $.AXUIElementCopyAttributeValue(el, $(name), r) === 0 ? r[0] : null; }
function kids(el) { const c = attr(el, 'AXChildren'); const out = []; if (c) for (let i = 0; i < c.count; i++) out.push(c.objectAtIndex(i)); return out; }
function appFor(bundle) {
  const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle);
  return list.count ? list.objectAtIndex(0) : null;
}
function element(bundle) { const app = appFor(bundle); return app ? $.AXUIElementCreateApplication(app.processIdentifier) : null; }
/** Every element under the app's windows, breadth first, up to a budget, with what identifies it. */
function walk(bundle, visit, budget = 4000) {
  const root = element(bundle); if (!root) return;
  const queue = []; const ws = attr(root, 'AXWindows'); if (ws) for (let i = 0; i < ws.count; i++) queue.push([ws.objectAtIndex(i), 0, i]);
  const bar = attr(root, 'AXMenuBar'); if (bar) queue.push([bar, 0, -1]);
  while (queue.length && budget-- > 0) {
    const [el, depth, win] = queue.shift();
    const node = { el, win, depth, role: str(attr(el, 'AXRole')), subrole: str(attr(el, 'AXSubrole')), title: str(attr(el, 'AXTitle')), desc: str(attr(el, 'AXDescription')), value: attr(el, 'AXValue') };
    if (visit(node) === false) return;
    if (depth < 30) for (const k of kids(el)) queue.push([k, depth + 1, win]);
  }
}
const label = (n) => [n.title, n.desc, str(n.value)].filter(Boolean).join(' ');
function matches(n, q) {
  if (q.role && n.role !== q.role) return false;
  if (q.subrole && n.subrole !== q.subrole) return false;
  if (q.window !== undefined && n.win !== q.window) return false;
  if (q.label !== undefined && !(n.title === q.label || n.desc === q.label)) return false;
  if (q.contains !== undefined && !label(n).includes(q.contains)) return false;
  return true;
}
function first(bundle, q) { let hit = null; walk(bundle, (n) => { if (matches(n, q)) { hit = n; return false; } }); return hit; }
function windows(bundle) {
  const pid = bundle ? (appFor(bundle) ? appFor(bundle).processIdentifier : -1) : null;
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
  const out = [];
  for (let i = 0; i < list.count; i++) {
    const w = list.objectAtIndex(i);
    const get = (k) => { const v = w.objectForKey(k); return v.isNil() ? null : ObjC.unwrap(v); };
    if (get('kCGWindowLayer') !== 0 || (pid !== null && get('kCGWindowOwnerPID') !== pid)) continue;
    const b = w.objectForKey('kCGWindowBounds');
    out.push({ id: get('kCGWindowNumber'), pid: get('kCGWindowOwnerPID'), owner: get('kCGWindowOwnerName'), title: get('kCGWindowName') || '',
      x: ObjC.unwrap(b.objectForKey('X')), y: ObjC.unwrap(b.objectForKey('Y')), w: ObjC.unwrap(b.objectForKey('Width')), h: ObjC.unwrap(b.objectForKey('Height')) });
  }
  return out;
}
const FLAGS = { cmd: 0x100000, shift: 0x20000, ctrl: 0x40000, alt: 0x80000 };
function key(code, mods) {
  const flags = (mods || []).reduce((f, m) => f | FLAGS[m], 0);
  for (const down of [true, false]) { const e = $.CGEventCreateKeyboardEvent(null, code, down); $.CGEventSetFlags(e, flags); $.CGEventPost($.kCGHIDEventTap, e); delay(0.03); }
}
function click(x, y) {
  for (const type of [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp]) { $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), $.kCGMouseButtonLeft)); delay(0.05); }
}
function move(x, y) { $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft)); }
function ocr(path, words) {
  const req = $.VNRecognizeTextRequest.alloc.init;
  req.usesLanguageCorrection = false;
  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(path), $.NSDictionary.dictionary);
  handler.performRequestsError($.NSArray.arrayWithObject(req), null);
  const results = req.results; let seen = '';
  for (let i = 0; i < results.count; i++) { const top = results.objectAtIndex(i).topCandidates(1); if (top.count) seen += ' ' + top.objectAtIndex(0).string.js; }
  return words.map((w) => seen.toLowerCase().includes(w.toLowerCase()));
}

function run(argv) {
  const [cmd, json] = argv; const a = JSON.parse(json || '{}');
  switch (cmd) {
    case 'front': { const app = $.NSWorkspace.sharedWorkspace.frontmostApplication; return JSON.stringify({ name: app.localizedName.js, bundle: app.bundleIdentifier.isNil() ? null : app.bundleIdentifier.js, pid: app.processIdentifier }); }
    case 'fixture-front': {
      const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      const pid = app.processIdentifier, bundle = str(app.bundleIdentifier);
      if (pid !== a.notePid && (bundle !== a.browser || (a.browserPid && a.browserPid !== pid))) return '"not-mine"';
      const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
        $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
      const windows = [];
      for (let i = 0; i < list.count; i++) {
        const row = list.objectAtIndex(i);
        const get = (k) => ObjC.unwrap(row.objectForKey(k));
        if (get('kCGWindowOwnerPID') !== pid || get('kCGWindowLayer') !== 0) continue;
        windows.push(get('kCGWindowNumber'));
      }
      if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier !== pid) return 'null';
      if (windows.length !== 1 || !Number.isSafeInteger(windows[0]) || windows[0] <= 0) return 'null';
      const window = windows[0];
      if (pid === a.notePid ? window !== a.noteWindow : a.browserWindow && window !== a.browserWindow) return '"not-mine"';
      return JSON.stringify({ pid, window, kind: pid === a.notePid ? 'note' : 'browser' });
    }
    case 'running': return JSON.stringify(!!appFor(a.bundle));
    case 'activate': { const app = appFor(a.bundle); return JSON.stringify(app ? app.activateWithOptions($.NSApplicationActivateAllWindows) : false); }
    case 'windows': return JSON.stringify(windows(a.bundle));
    case 'screen': {
      const s = $.NSScreen.mainScreen, f = s.frame, v = s.visibleFrame;
      return JSON.stringify({ x: v.origin.x, y: f.size.height - v.origin.y - v.size.height, w: v.size.width, h: v.size.height });
    }
    case 'focused': {
      const root = element(a.bundle); if (!root) return JSON.stringify({ has: 'not running' });
      const f = attr(root, 'AXFocusedUIElement'); if (!f) return JSON.stringify({ has: 'unreadable', role: null });
      const role = str(attr(f, 'AXRole')), subrole = str(attr(f, 'AXSubrole')), v = str(attr(f, 'AXValue'));
      return JSON.stringify({ role, subrole, has: v === null ? 'unreadable' : (a.words || []).every((w) => v.includes(w)) ? 'found' : 'missing', empty: v === '' });
    }
    case 'lines': {
      const root = element(a.bundle); const f = root && attr(root, 'AXFocusedUIElement'); const v = f ? str(attr(f, 'AXValue')) : null;
      return JSON.stringify(v === null ? [] : v.split('\n').filter((l) => l.includes(a.word)).map((l) => l.slice(0, 200)));
    }
    case 'count': { let n = 0; walk(a.bundle, (x) => { if (matches(x, a.query)) n++; }); return JSON.stringify(n); }
    case 'labels': { const out = []; walk(a.bundle, (x) => { if (matches(x, a.query)) out.push(label(x).slice(0, 120)); }); return JSON.stringify(out.slice(0, 50)); }
    case 'press': { const n = first(a.bundle, a.query); return JSON.stringify(n ? $.AXUIElementPerformAction(n.el, $('AXPress')) === 0 : false); }
    case 'focus': { const n = first(a.bundle, a.query); return JSON.stringify(n ? $.AXUIElementSetAttributeValue(n.el, $('AXFocused'), $.NSNumber.numberWithBool(true)) === 0 : false); }
    case 'set': { const n = first(a.bundle, a.query); return JSON.stringify(n ? $.AXUIElementSetAttributeValue(n.el, $('AXValue'), $(a.value)) === 0 : false); }
    case 'key': key(a.code, a.mods); return 'true';
    case 'click': click(a.x, a.y); return 'true';
    case 'hover': move(a.x, a.y); return 'true';
    case 'ocr': return JSON.stringify(ocr(a.path, a.words));
    case 'space': return JSON.stringify($.CGSGetActiveSpace($.CGSMainConnectionID()));
    case 'roles': {
      // Discovery: the shape of an app's windows (roles, and the titles of controls only), never the text it shows.
      const out = [];
      walk(a.bundle, (x) => { if (x.depth <= (a.depth || 8)) out.push('  '.repeat(x.depth) + x.role + (x.subrole ? '/' + x.subrole : '') + (/Button|MenuItem|TextField|TextArea|Window|Tab/.test(x.role || '') && x.title ? ' "' + x.title.slice(0, 40) + '"' : '') + (x.desc && /Button|TextField|TextArea/.test(x.role || '') ? ' (' + x.desc.slice(0, 40) + ')' : '')); }, 1500);
      return out.join('\n');
    }
    default: throw new Error('unknown command ' + cmd);
  }
}
