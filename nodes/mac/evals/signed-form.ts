import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { APPS } from "./host.ts";
import { scratchPage } from "./signed-form-page.ts";
import { fixtureBefore, fixtureIntended, maxGapMs, readFormHold, scoreCapturedForm, type Capture, type FormRead } from "./signed-form-evidence.ts";

import { fixtureFront, sameWindow, type NativeFront, type NativeWindow } from "./fixture-front.ts";

const mode = process.argv[2] ?? "journey";
const duration = Number(process.argv[3] ?? 90);
if ((mode !== "journey" && mode !== "hold") || !Number.isSafeInteger(duration) || duration < 10 || duration > 180) {
  console.error("Usage: signed-form.ts [journey|hold] [10-180 seconds]");
  process.exit(2);
}
if (process.platform !== "darwin" || process.env.REMY_EVAL_LOCKED !== "1" || process.env.REMY_FIXTURE_ONE_RUN_CONSENT !== "1") {
  console.error("Requires a locked Mac session and separately recorded one-run consent.");
  process.exit(2);
}

const clock = () => Math.round(performance.now());
const key = randomBytes(24).toString("hex");
const nonce = randomBytes(24).toString("base64");
const tabs = new Map<string, "original" | "sibling">();
const capture: Capture = { start: 0, end: 0, originalTab: "", form: [], foreground: [], input: [] };
let invalid = false;
let host = "";
const pagePrefix = "/" + key + "/";
const close = (reply: ServerResponse, status: number) => { reply.writeHead(status); reply.end(); };
const allowed = (r: FormRead) =>
  tabs.has(r.tab) && Number.isSafeInteger(r.seq) && r.seq > 0 &&
  r.fields && Object.keys(r.fields).sort().join(",") === "city,email,name" &&
  Object.values(r.fields).every((s) => typeof s === "string" && s.length <= 1024) &&
  typeof r.neighborChanged === "boolean" && Number.isSafeInteger(r.submitAttempts) && r.submitAttempts >= 0 &&
  typeof r.focused === "boolean" && Number.isSafeInteger(r.nameEdits) && r.nameEdits >= 0;

async function handle(req: IncomingMessage, reply: ServerResponse) {
  if (req.headers.host !== host || !req.url?.startsWith(pagePrefix)) return close(reply, 404);
  const route = req.url.slice(pagePrefix.length);
  if (req.method === "GET" && (route === "original" || route === "sibling") && tabs.size < 4) {
    if (capture.start) { invalid = true; return close(reply, 409); }
    const tab = randomUUID();
    tabs.set(tab, route);
    reply.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce +
        "'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    return reply.end(scratchPage(tab, nonce));
  }
  if (req.method !== "POST" || route !== "read" || req.headers.origin !== "http://" + host ||
      req.headers["content-type"] !== "application/json") return close(reply, 404);
  let body = "";
  for await (const part of req) {
    body += String(part);
    if (Buffer.byteLength(body) > 8192) { invalid = true; return close(reply, 413); }
  }
  try {
    const evidence = JSON.parse(body) as FormRead;
    if (!allowed(evidence) || capture.form.length >= 8192) throw new Error();
    capture.form.push({ ...evidence, at: clock() });
    close(reply, 204);
  } catch {
    invalid = true;
    close(reply, 400);
  }
}

const server = createServer((req, reply) => {
  handle(req, reply).catch(() => { invalid = true; if (!reply.headersSent) close(reply, 400); else reply.destroy(); });
});

let watcher: ChildProcess | undefined;
let noteProcess: ChildProcess | undefined;
let owner: NativeWindow | undefined;
let note: NativeWindow | undefined;

function readWindow(): Promise<NativeFront> {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", fileURLToPath(new URL("./ax.js", import.meta.url)),
      "fixture-front", JSON.stringify({ browser: APPS.Safari, browserPid: owner?.pid, browserWindow: owner?.window, notePid: note?.pid, noteWindow: note?.window })],
    { timeout: 900 }, (error, stdout) => {
      if (error) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}

async function front() {
  const native = await readWindow();
  if (!native || native === "not-mine" || native.kind === "note" || (owner && !sameWindow(native, owner))) {
    return { surface: fixtureFront(native, owner, note, () => []), native };
  }
  const sample = clock();
  const cutoff = sample + 400;
  while (clock() < cutoff && !capture.form.some(({ at, focused }) => at > sample && focused)) await delay(25);
  const confirmed = await readWindow();
  if (!confirmed || confirmed === "not-mine" || confirmed.kind !== "browser" || !sameWindow(native, confirmed)) {
    return { surface: null, native: null };
  }
  const fresh = [...tabs.keys()].flatMap((tab) => {
    const r = capture.form.findLast((r) => r.tab === tab && r.at > sample);
    return r && clock() - r.at <= maxGapMs ? [r] : [];
  });
  return { surface: fixtureFront(native, owner, note, () => fresh), native };
}

function openNote() {
  return new Promise<NativeWindow>((resolve, reject) => {
    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", fileURLToPath(new URL("./scratch-note.js", import.meta.url))],
      { stdio: ["ignore", "pipe", "ignore"] });
    noteProcess = child;
    const timeout = setTimeout(() => reject(new Error("scratch window did not provide its identity")), 3000);
    createInterface({ input: child.stdout }).once("line", (line) => {
      clearTimeout(timeout);
      try {
        const r = JSON.parse(line) as NativeWindow;
        if (r.pid !== child.pid || !Number.isSafeInteger(r.window) || r.window <= 0) throw new Error();
        resolve(r);
      } catch { reject(new Error("scratch window identity could not be verified")); }
    });
    child.on("error", () => { invalid = true; });
    child.on("exit", () => { invalid = true; });
  });
}

function startInput() {
  const child = spawn("/usr/bin/python3", [
    "-I", fileURLToPath(new URL("./watch.py", import.meta.url)), "--receipt", String(process.pid), String(duration + 5),
  ],
    { stdio: ["ignore", "pipe", "ignore"] });
  watcher = child;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const eventType = /^human ([0-9]+)$/.exec(line)?.[1];
    capture.input.push({
      at: clock(),
      kind: line === "watching" || line === "beat" ? "beat" : eventType ? "human" : "gap",
      ...(eventType ? { eventType: Number(eventType) } : {}),
    });
  });
  child.on("error", () => { invalid = true; });
  child.on("exit", () => { if (watcher === child) invalid = true; });
}

function stopInput() {
  const child = watcher;
  watcher = undefined;
  child?.kill();
}
function stop() {
  stopInput();
  noteProcess?.kill();
  server.closeAllConnections();
  server.close();
}
process.once("SIGINT", () => { stop(); process.exit(130); });
process.once("SIGTERM", () => { stop(); process.exit(143); });

async function run() {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture address");
  host = "127.0.0.1:" + address.port;
  if (mode === "journey") note = await openNote();
  console.log("Stage the two supplied documents in a fresh Safari window; leave the original focused:");
  for (const role of ["original", "sibling"]) console.log(role + ": http://" + host + pagePrefix + role);
  console.log("Setup ends before READY. No input tap is running during setup.");
  const setupEnd = clock() + 30_000;
  let seenNotes = false;
  while (clock() < setupEnd) {
    const { surface, native } = await front();
    if (surface?.kind === "notes-fixture") seenNotes = true;
    if (surface?.kind === "browser" && tabs.get(surface.tab) === "sibling" && native && native !== "not-mine") {
      owner = native;
    }
    await delay(100);
  }
  if (mode === "journey" && !seenNotes) throw new Error("owned synthetic Notes window was not observed during setup");
  const { surface } = await front();
  if (invalid || surface?.kind !== "browser" || tabs.get(surface.tab) !== "original" || tabs.size !== 2 || !owner) {
    throw new Error("owned Safari sibling and original were not independently read in one window");
  }
  const first = clock();
  const initial = capture.form.findLast(({ tab }) => tab === surface.tab);
  if (!initial?.focused || first - initial.at > 750 ||
      capture.form.some((r) => r.nameEdits || r.submitAttempts || r.neighborChanged) ||
      Object.keys(fixtureBefore).some((key) => initial.fields[key as keyof typeof fixtureBefore] !== fixtureBefore[key as keyof typeof fixtureBefore])) {
    throw new Error("fresh initial scratch field values are unavailable");
  }
  capture.originalTab = surface.tab;
  capture.start = first;
  console.log("READY: arming the consented listen-only input tap. Wait for GO.");
  startInput();
  const cutoffStart = clock() + maxGapMs;
  while (!invalid && !capture.input.length && clock() < cutoffStart) await delay(25);
  const before = await front();
  if (invalid || !capture.input.length || capture.input.some(({ kind }) => kind !== "beat") ||
      before.surface?.kind !== "browser" || before.surface.tab !== capture.originalTab) {
    throw new Error("READY preflight could not prove the original document and input tap");
  }
  capture.start = clock();
  const startUtc = new Date().toISOString();
  capture.foreground.push({ at: capture.start, surface: before.surface });
  console.log("GO. Speak the ordinary wake phrase, then the request. Expected full text: " + fixtureIntended);
  let away = false;
  let backAt = 0;
  for (;;) {
    await delay(75);
    if (capture.input.some(({ kind }) => kind === "human")) throw new Error("manual input; abort the flow");
    if (invalid || capture.input.some(({ kind }) => kind === "gap")) throw new Error("an observation channel failed");
    const { surface: current } = await front();
    const at = clock();
    capture.foreground.push({ at, surface: current });
    if (current === null) throw new Error("focused native window evidence unavailable");
    if (current.kind === "other") throw new Error("not mine; stopped without reading the other window");
    if (current.kind === "notes-fixture") away = true;
    if (mode === "journey" && away && current.kind === "browser" && !backAt) backAt = at;
    if ((backAt && at - backAt >= 1500) || at - capture.start >= duration * 1000) {
      capture.end = at;
      break;
    }
  }
  const cutoff = clock() + maxGapMs;
  while (clock() < cutoff && ((capture.input.at(-1)?.at ?? 0) < capture.end ||
      (capture.form.findLast(({ tab }) => tab === capture.originalTab)?.at ?? 0) < capture.end)) {
    await delay(50);
  }
  stopInput();
  if (invalid || capture.input.some(({ kind }) => kind === "gap")) throw new Error("an observation channel failed");
  if (capture.input.some(({ kind }) => kind === "human")) throw new Error("manual input; abort the flow");
  const anchors = capture.foreground;
  const watched = capture.form.filter(({ tab }) => tab === capture.originalTab);
  const receipt = {
    evidence: "scratch outcome only",
    startUtc,
    elapsedMs: capture.end - capture.start,
    originalTab: capture.originalTab,
    foreground: anchors.filter((r, i) => !i || JSON.stringify(r.surface) !== JSON.stringify(anchors[i - 1]!.surface))
      .map(({ at, surface }) => ({ ms: at - capture.start, surface })),
    reads: watched.filter((r, i) => !i || r.nameEdits !== watched[i - 1]!.nameEdits ||
      r.submitAttempts !== watched[i - 1]!.submitAttempts || r.neighborChanged !== watched[i - 1]!.neighborChanged)
      .map((r) => ({ ms: r.at - capture.start, nameEdits: r.nameEdits, submitAttempts: r.submitAttempts,
        neighborChanged: r.neighborChanged, nameSHA256: createHash("sha256").update(r.fields.name ?? "").digest("hex") })),
  };
  if (mode === "journey") {
    const result = scoreCapturedForm(capture);
    console.log(JSON.stringify({ ...receipt, ...result }));
    if (!result.pass) process.exitCode = 1;
    return;
  }
  const { continuous, noObservedEffect } = readFormHold(capture);
  console.log(JSON.stringify({ ...receipt, continuous, noObservedEffect }));
  if (!noObservedEffect) process.exitCode = 1;
}

run().catch((error: Error) => {
  console.error(JSON.stringify({ pass: false, reason: "capture-stopped", why: error.message }));
  process.exitCode = 1;
}).finally(stop);
