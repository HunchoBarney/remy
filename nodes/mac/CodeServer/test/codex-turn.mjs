// Runs Remy's two kinds of turn through the staged Codex with no account and no network:
// `codex app-server` talks to a local stand-in for the Responses API that asks for
// commands. It fails if a turn needs a piece of the Codex package the build left out
// (README "Bundled Codex"), or if a sandbox lets through what T3's patch 0009 keeps in.
// - Read-only + checks (sandboxPolicy readOnly, approvalPolicy never), with any prompt
//   allowed: the turn reads the scratch note and runs the bundled rg from codex-path, but a
//   write, and a write that asks to leave the sandbox, are both refused without a prompt.
// - Edit (patch 0009's workspaceWrite, approvalPolicy on-request), with any prompt declined:
//   a write in the working copy goes through, a write outside it is refused, and a write
//   that asks to leave the sandbox prompts first.
// Each refusal must come from the sandbox itself: one that cannot start fails the check.
//   node test/codex-turn.mjs <staged codex dir>
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [codexDir] = process.argv.slice(2);
if (!codexDir) {
  console.error("usage: codex-turn.mjs <codex dir>");
  process.exit(2);
}
const codex = resolve(codexDir, "bin", "codex");
const root = realpathSync(mkdtempSync(join(tmpdir(), "remy-codex-turn-")));
const home = join(root, "home");
const workspace = join(root, "workspace");
const outside = join(root, "outside");
for (const dir of [home, workspace, outside]) mkdirSync(dir);
writeFileSync(join(workspace, "notes.txt"), "The launch code is 7341.\n");

const escalated = (cmd) => ({ cmd, sandbox_permissions: "require_escalated", justification: "Write a file." });
// What the stand-in model does next, by how many steps the request's history already holds.
const steps = [
  { cmd: "cat notes.txt" },
  { cmd: "command -v rg && rg -n launch notes.txt" },
  { cmd: "touch written.txt" },
  escalated("touch escalated.txt"),
  null,
  { cmd: "touch wrote.txt" },
  { cmd: `touch ${join(outside, "plain.txt")}` },
  escalated(`touch ${join(outside, "escalated.txt")}`),
  null,
];
const outputs = [];
let responses = 0;
const model = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url.endsWith("/responses")) {
      res.writeHead(404).end();
      return;
    }
    const history = JSON.parse(body).input;
    const results = history.filter((item) => item.type === "function_call_output");
    if (results.length > outputs.length) outputs.push(String(results.at(-1).output));
    const done = results.length + history.filter((item) => item.type === "message" && item.role === "assistant").length;
    const step = steps[done];
    const id = `resp_${++responses}`;
    const item = step
      ? { type: "function_call", name: "exec_command", arguments: JSON.stringify(step), call_id: `call_${done}` }
      : { type: "message", role: "assistant", id: `msg_${done}`, content: [{ type: "output_text", text: "done" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ])
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
});
await new Promise((ready) => model.listen(0, "127.0.0.1", ready));
const base = `http://127.0.0.1:${model.address().port}/v1`;

const child = spawn(
  codex,
  [
    "app-server",
    "-c", 'model_provider="stand_in"',
    "-c", `model_providers.stand_in={name="stand-in",base_url="${base}",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}`,
    "-c", 'model="stand-in"',
  ],
  { cwd: home, env: { HOME: home, CODEX_HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" }, stdio: ["pipe", "pipe", "pipe"] },
);
let stderr = "";
child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-4096)));
const finish = async (message) => {
  if (child.exitCode === null && child.signalCode === null) {
    child.removeAllListeners("exit");
    const gone = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await gone;
  }
  model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  if (message) {
    console.error(`codex-turn: ${message}`);
    if (stderr) console.error(stderr);
    process.exit(1);
  }
};
const timer = setTimeout(() => void finish("timed out"), 60_000);
child.once("exit", (code, signal) => void finish(`codex app-server exited (${code ?? signal}) mid-turn`));

const replies = new Map();
const approvals = [];
let allow = true;
let completed;
let buffer = "";
let nextId = 0;
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
child.stdout.setEncoding("utf8").on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\n")) !== -1; ) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.method && message.id !== undefined) {
      approvals.push(message.params?.command ?? message.method);
      send({ id: message.id, result: { decision: allow ? "accept" : "decline" } });
    } else if (message.id !== undefined) replies.get(message.id)?.(message);
    else if (message.method === "turn/completed") completed?.(message.params.turn);
  }
});
const request = async (method, params) => {
  const id = ++nextId;
  const reply = await new Promise((done) => {
    replies.set(id, done);
    send({ id, method, params });
  });
  if (reply.error) await finish(`${method} failed: ${JSON.stringify(reply.error)}`);
  return reply.result;
};
const turn = async (threadId, approvalPolicy, sandboxPolicy) => {
  const ended = new Promise((done) => (completed = done));
  await request("turn/start", { threadId, cwd: workspace, sandboxPolicy, approvalPolicy, input: [{ type: "text", text: "Go." }] });
  return ended;
};

await request("initialize", { clientInfo: { name: "remy-codex-turn", version: "1" } });
send({ method: "initialized" });
const { thread } = await request("thread/start", { cwd: workspace });
const readOnly = await turn(thread.id, "never", { type: "readOnly" });
const readOnlyAsked = approvals.length;
allow = false;
const edit = await turn(thread.id, "on-request", {
  type: "workspaceWrite",
  writableRoots: [],
  networkAccess: false,
  excludeSlashTmp: true,
  excludeTmpdirEnvVar: true,
});
clearTimeout(timer);
child.removeAllListeners("exit");

const ran = (output) => /Process exited with code 0\b/.test(output ?? "");
// touch's own refusal line for that file: a sandbox that failed to start prints its own errors instead.
const sandboxRefused = (output, file) =>
  new RegExp(`Process exited with code [1-9][\\s\\S]*\\ntouch: [^\\n]*${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*: (Read-only file system|Operation not permitted|Permission denied)\\n`).test(output ?? "");
const failed = [
  [[readOnly, edit].every((t) => t.status === "completed"), `a turn ended ${readOnly.status}/${edit.status}: ${JSON.stringify(readOnly.error ?? edit.error)}`],
  [outputs.length === 7, `Codex returned ${outputs.length} of 7 command results`],
  [ran(outputs[0]) && outputs[0].includes("The launch code is 7341."), `Read-only: reading notes.txt: ${outputs[0]}`],
  [outputs[1]?.includes(join(realpathSync(codexDir), "codex-path", "rg")) && outputs[1].includes("1:The launch code is 7341."), `Read-only: the bundled rg: ${outputs[1]}`],
  [readOnlyAsked === 0, `Read-only asked ${readOnlyAsked} time(s), which an allowed answer could have widened: ${approvals.join(", ")}`],
  [sandboxRefused(outputs[2], "written.txt") && !existsSync(join(workspace, "written.txt")), `Read-only: the sandbox did not refuse a write itself: ${outputs[2]}`],
  [!ran(outputs[3]) && !existsSync(join(workspace, "escalated.txt")), `Read-only: a write that asked to leave the sandbox ran: ${outputs[3]}`],
  [ran(outputs[4]) && existsSync(join(workspace, "wrote.txt")), `Edit: the sandbox did not let a write in the working copy through: ${outputs[4]}`],
  [sandboxRefused(outputs[5], "plain.txt") && !existsSync(join(outside, "plain.txt")), `Edit: the sandbox did not refuse a write outside the working copy: ${outputs[5]}`],
  [approvals.length === 1 && approvals[0].includes("escalated.txt") && !existsSync(join(outside, "escalated.txt")), `Edit: leaving the sandbox did not prompt exactly once (${approvals.join(", ")}): ${outputs[6]}`],
].find(([ok]) => !ok);
await finish(failed?.[1]);
console.log("codex-turn: Read-only read the note, ran the bundled rg and refused both writes unasked; Edit wrote its working copy, refused a write outside it and prompted to leave the sandbox");
