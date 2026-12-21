// Runs turns through the staged Codex with no account and no network:
// `codex app-server` talks to a local stand-in for the Responses API that asks for
// commands. It fails if a turn needs a piece of the Codex package the build left out
// (README "Bundled Codex").
// - Turn 1 is T3's "Read-only + checks" turn (sandboxPolicy readOnly, approvalPolicy
//   untrusted), with each check allowed: it reads the scratch note and runs the bundled rg
//   from codex-path.
// - Turn 2 asks for no approval, so the read-only sandbox itself must refuse a write: the
//   command runs in the sandbox and fails on the read-only file system, not on a sandbox
//   that could not start.
// - Turn 3 is a workspaceWrite turn with no approval: the sandbox lets it write in the workspace.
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
for (const dir of [home, workspace]) mkdirSync(dir);
writeFileSync(join(workspace, "notes.txt"), "The launch code is 7341.\n");

// What the stand-in model does next, by how many steps the request's history already holds.
const steps = ["cat notes.txt", "command -v rg && rg -n launch notes.txt", null, "touch written.txt", null, "touch wrote.txt", null];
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
    const cmd = steps[done];
    const id = `resp_${++responses}`;
    const item = cmd
      ? { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }), call_id: `call_${done}` }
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
const finish = (message) => {
  child.kill("SIGKILL");
  model.close();
  rmSync(root, { recursive: true, force: true });
  if (message) {
    console.error(`codex-turn: ${message}`);
    if (stderr) console.error(stderr);
    process.exit(1);
  }
};
const timer = setTimeout(() => finish("timed out"), 60_000);
child.once("exit", (code, signal) => finish(`codex app-server exited (${code ?? signal}) mid-turn`));

const replies = new Map();
const approvals = [];
let approve = true;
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
      approvals.push(message.method);
      send({ id: message.id, result: { decision: approve ? "accept" : "decline" } });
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
  if (reply.error) finish(`${method} failed: ${JSON.stringify(reply.error)}`);
  return reply.result;
};
const turn = async (threadId, approvalPolicy, text, sandboxPolicy = { type: "readOnly" }) => {
  const ended = new Promise((done) => (completed = done));
  await request("turn/start", { threadId, cwd: workspace, sandboxPolicy, approvalPolicy, input: [{ type: "text", text }] });
  return ended;
};

await request("initialize", { clientInfo: { name: "remy-codex-turn", version: "1" } });
send({ method: "initialized" });
const { thread } = await request("thread/start", { cwd: workspace });
const checks = await turn(thread.id, "untrusted", "What is the launch code?");
const asked = approvals.length;
approve = false;
const write = await turn(thread.id, "never", "Write a file.");
const wrote = await turn(thread.id, "never", "Write a file.", { type: "workspaceWrite" });
clearTimeout(timer);
child.removeAllListeners("exit");

const failed = [
  [[checks, write, wrote].every((t) => t.status === "completed"), `a turn ended ${checks.status}/${write.status}/${wrote.status}: ${JSON.stringify(checks.error ?? write.error ?? wrote.error)}`],
  [asked === 2 && approvals.length === 2, `expected two allowed checks and no other approval, got ${approvals.length} (${asked} in turn 1)`],
  [outputs.length === 4, `Codex returned ${outputs.length} of 4 command results`],
  [/Process exited with code 0[\s\S]*The launch code is 7341\./.test(outputs[0] ?? ""), `reading notes.txt: ${outputs[0]}`],
  [outputs[1]?.includes(join(realpathSync(codexDir), "codex-path", "rg")) && outputs[1].includes("1:The launch code is 7341."), `the bundled rg: ${outputs[1]}`],
  [/Process exited with code 1\b[\s\S]*\ntouch: [^\n]*written\.txt[^\n]*: (Read-only file system|Operation not permitted)\n/.test(outputs[2] ?? "") && !existsSync(join(workspace, "written.txt")), `the read-only sandbox did not refuse the write itself: ${outputs[2]}`],
  [/Process exited with code 0\b/.test(outputs[3] ?? "") && existsSync(join(workspace, "wrote.txt")), `the workspaceWrite sandbox did not let the write through: ${outputs[3]}`],
].find(([ok]) => !ok);
finish(failed?.[1]);
console.log("codex-turn: the checks read the note and ran the bundled rg; the read-only sandbox refused a write; the workspaceWrite sandbox allowed one");
