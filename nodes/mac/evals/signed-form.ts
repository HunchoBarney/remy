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
import { FormReadGrant } from "./form-read-grant.ts";
import { stopInputTap, type TapStop } from "./stop-input-tap.ts";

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
const reads = new FormReadGrant();
let focusProbe: { token: string; deadline: number; tabs: Set<string> } | undefined;
let fieldRead: FormRead | undefined;
let siblingSeen: { at: number; dirty: boolean } | undefined;
let abortRequested = false;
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
  if (req.method !== "POST" || !["state", "focus", "focus-proof", "read"].includes(route) || req.headers.origin !== "http://" + host ||
      req.headers["content-type"] !== "application/json") return close(reply, 404);
  let body = "";
  for await (const part of req) {
    body += String(part);
    if (Buffer.byteLength(body) > 8192) { invalid = true; return close(reply, 413); }
  }
  if (abortRequested) return close(reply, 409);
  try {
    const r = JSON.parse(body);
    if (!tabs.has(r.tab)) throw new Error();
    if (route === "state") {
      if (Object.keys(r).sort().join(",") !== "nameEdits,neighborChanged,submitAttempts,tab" ||
          !Number.isSafeInteger(r.nameEdits) || r.nameEdits < 0 || typeof r.neighborChanged !== "boolean" ||
          !Number.isSafeInteger(r.submitAttempts) || r.submitAttempts < 0) throw new Error();
      if (tabs.get(r.tab) === "sibling") {
        const at = clock();
        const dirty = r.nameEdits > 0 || r.neighborChanged || r.submitAttempts > 0;
        siblingSeen = { at, dirty: dirty || !!siblingSeen?.dirty };
        if (capture.start && capture.form.length < 8192) {
          capture.form.push({ tab: r.tab, at, seq: 0, fields: {}, focused: false,
            nameEdits: r.nameEdits, neighborChanged: r.neighborChanged, submitAttempts: r.submitAttempts });
        }
      }
      return close(reply, 204);
    }
    if (route === "focus") {
      if (Object.keys(r).join(",") !== "tab") throw new Error();
      const probe = focusProbe && clock() <= focusProbe.deadline ? focusProbe.token : undefined;
      reply.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return reply.end(JSON.stringify({ probe, token: reads.tokenFor(r.tab, clock()) }));
    }
    if (route === "focus-proof") {
      if (Object.keys(r).sort().join(",") !== "probe,tab") throw new Error();
      if (focusProbe && r.probe === focusProbe.token && clock() <= focusProbe.deadline) focusProbe.tabs.add(r.tab);
      return close(reply, 204);
    }
    if (!reads.tokenFor(r.tab, clock()) || reads.tokenFor(r.tab, clock()) !== r.token) return close(reply, 409);
    const evidence: FormRead = {
      tab: r.tab, seq: r.seq, fields: r.fields, nameEdits: r.nameEdits,
      neighborChanged: r.neighborChanged, submitAttempts: r.submitAttempts, focused: r.focused, at: clock(),
    };
    if (!allowed(evidence) || !reads.accept(r.tab, r.token, clock(), evidence)) throw new Error();
    if (abortRequested) return close(reply, 409);
    fieldRead = evidence;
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
let tapStopped = false;
let stopPromise: Promise<TapStop> | undefined;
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

async function front(withFields = false) {
  const native = await readWindow();
  if (!native || native === "not-mine" || native.kind === "note" || (owner && !sameWindow(native, owner))) {
    return { surface: fixtureFront(native, owner, note, () => []), native };
  }
  const probe = { token: randomUUID(), deadline: clock() + 400, tabs: new Set<string>() };
  focusProbe = probe;
  while (clock() < probe.deadline && !probe.tabs.size && !invalid) await delay(20);
  const confirmed = await readWindow();
  focusProbe = undefined;
  if (!confirmed || confirmed === "not-mine" || confirmed.kind !== "browser" || !sameWindow(native, confirmed)) {
    return { surface: null, native: null };
  }
  const surface = fixtureFront(native, owner, note, () => [...probe.tabs].map((tab) => ({ tab, focused: true })));
  if (!withFields || surface?.kind !== "browser" || surface.tab !== capture.originalTab) return { surface, native };
  if (!owner || !sameWindow(native, owner) || invalid) return { surface: null, native: null };

  fieldRead = undefined;
  const deadline = clock() + maxGapMs;
  reads.issue(surface.tab, randomUUID(), deadline);
  while (clock() < deadline && !fieldRead && !invalid) await delay(20);
  const after = await readWindow();
  const match = !!after && after !== "not-mine" && after.kind === "browser" && sameWindow(native, after);
  const read = reads.take(match && !invalid && !abortRequested, clock()) as FormRead | undefined;
  fieldRead = undefined;
  if (!read || capture.form.length >= 8192) return { surface: null, native: null };
  return { surface, native, read };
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
    if (line === "stopped") { tapStopped = true; return; }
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

function drainInput() {
  if (stopPromise) return stopPromise;
  const child = watcher;
  watcher = undefined;
  return stopPromise = child ? stopInputTap(child, () => tapStopped) : Promise.resolve<TapStop>("stopped");
}

function stopFixture() {
  noteProcess?.kill();
  server.closeAllConnections();
  server.close();
}
function abort() { abortRequested = true; invalid = true; reads.revoke(); }
process.once("SIGINT", abort);
process.once("SIGTERM", abort);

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
  while (clock() < setupEnd && !invalid) {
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
  capture.originalTab = surface.tab;
  capture.start = clock();
  console.log("READY: arming the consented listen-only input tap. Wait for GO.");
  startInput();
  const cutoffStart = clock() + maxGapMs;
  while (!invalid && !capture.input.length && clock() < cutoffStart) await delay(25);
  const before = await front(true);
  if (invalid || !capture.input.length || capture.input.some(({ kind }) => kind !== "beat") ||
      before.surface?.kind !== "browser" || before.surface.tab !== capture.originalTab || !before.read ||
      !siblingSeen || siblingSeen.dirty ||
      before.read.nameEdits !== 0 || before.read.neighborChanged || before.read.submitAttempts !== 0 ||
      Object.entries(fixtureBefore).some(([key, value]) => before.read.fields[key as keyof typeof fixtureBefore] !== value)) {
    throw new Error("READY preflight could not prove the original blank document and input tap");
  }
  capture.start = before.read.at;
  const startUtc = new Date().toISOString();
  capture.form.push(before.read);
  capture.foreground.push({ at: capture.start, surface: before.surface });
  console.log("GO. Speak the ordinary wake phrase, then the request. Expected full text: " + fixtureIntended);
  let away = false;
  let backAt = 0;
  for (;;) {
    await delay(75);
    if (capture.input.some(({ kind }) => kind === "human")) throw new Error("manual input; abort the flow");
    if (invalid || capture.input.some(({ kind }) => kind === "gap")) throw new Error("an observation channel failed");
    const { surface: current, read } = await front(true);
    const at = read?.at ?? clock();
    if (read) capture.form.push(read);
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
  while (clock() < cutoff && ((capture.input.at(-1)?.at ?? 0) < capture.end || (siblingSeen?.at ?? 0) < capture.end)) {
    await delay(50);
  }
  if (await drainInput() !== "stopped") throw new Error("input tap shutdown or final drain could not be verified");
  if (invalid || capture.input.some(({ kind }) => kind === "gap")) throw new Error("an observation channel failed");
  if (capture.input.some(({ kind }) => kind === "human")) throw new Error("manual input; abort the flow");
  const anchors = capture.foreground;
  const watched = capture.form.filter(({ tab }) => tab === capture.originalTab);
  const receipt = {
    evidence: "scratch outcome only",
    startUtc,
    elapsedMs: capture.end - capture.start,
    originalTab: capture.originalTab,
    sibling: siblingSeen?.dirty ? "changed" : (siblingSeen?.at ?? 0) >= capture.end ? "unchanged-through-end"
      : "unobserved-after-ms-" + Math.max(0, (siblingSeen?.at ?? capture.start) - capture.start),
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

run().catch(async (error: Error) => {
  const tap = await drainInput();
  process.exitCode = abortRequested ? 130 : 1;
  const reason = tap === "stopped" ? "capture-stopped" : tap === "unconfirmed" ? "stop-unconfirmed" : "missing-evidence";
  const why = tap === "stopped" ? error.message : tap === "unconfirmed"
    ? "the input tap did not exit after SIGKILL; observation may still be running"
    : "the input tap ended without a verified final drain";
  console.error(JSON.stringify({ pass: false, reason, why }));
}).finally(stopFixture);
