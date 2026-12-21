#!/usr/bin/env node
// Measures the whole helper process tree while idle: before any request (nothing
// started), after hello (T3 up), and after a turn (T3 and Codex up).
// Usage: node test/measure-idle.mjs [seconds per window, default 30]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { makeScratch, removeScratch, sleep, startHelper } from "./harness.mjs";

const WINDOW_SECONDS = Number(process.argv[2] ?? 30);
const SETTLE_MS = 5000;

const cpuSeconds = (time) => {
  const [rest, fraction = "0"] = time.trim().split(".");
  const parts = rest.split(/[-:]/).map(Number).reverse();
  return parts.reduce((sum, value, index) => sum + value * [1, 60, 3600, 86400][index], 0) + Number(`0.${fraction}`);
};

const usage = (rootPid) => {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time=,comm="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .map(([pid, ppid, rss, time, ...comm]) => ({ pid: +pid, ppid: +ppid, rssKiB: +rss, cpu: cpuSeconds(time), comm: comm.join(" ") }));
  const pids = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) if (pids.has(row.ppid) && !pids.has(row.pid)) pids.add(row.pid), (grew = true);
  }
  const mine = rows.filter((row) => pids.has(row.pid));
  for (const row of mine) {
    try {
      const fields = readFileSync(`/proc/${row.pid}/stat`, "utf8").split(") ")[1].split(" ");
      row.cpu = (Number(fields[11]) + Number(fields[12])) / 100;
    } catch {}
  }
  return mine;
};

const window = async (label, pid) => {
  await sleep(SETTLE_MS);
  const before = usage(pid);
  await sleep(WINDOW_SECONDS * 1000);
  const after = usage(pid);
  const cpu = after.reduce((sum, row) => sum + row.cpu, 0) - before.reduce((sum, row) => sum + row.cpu, 0);
  return {
    label,
    processes: after.map((row) => {
      const cpuBefore = before.find((entry) => entry.pid === row.pid)?.cpu ?? 0;
      return `${row.comm}: ${Math.round(row.rssKiB / 1024)} MiB, ${Math.round(((row.cpu - cpuBefore) / WINDOW_SECONDS) * 1000) / 10}% CPU`;
    }),
    rssMiB: Math.round((after.reduce((sum, row) => sum + row.rssKiB, 0) / 1024) * 10) / 10,
    cpuSecondsInWindow: Math.round(cpu * 100) / 100,
    cpuPercent: Math.round((cpu / WINDOW_SECONDS) * 1000) / 10,
  };
};

const scratch = makeScratch();
const helper = startHelper(scratch);
try {
  const results = [await window("spawned, no request yet", helper.pid)];
  const started = Date.now();
  await helper.ok("hello", { protocol: 1 }, 60_000);
  const helloMs = Date.now() - started;
  results.push({ ...(await window("after hello (T3 running)", helper.pid)), helloMs });
  const { turnId } = await helper.ok("turn.start", {
    cwd: scratch.workspace,
    prompt: "[replay:tool_call_read_only_on_request] measure",
    mode: "workspaceWrite",
  });
  const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
  await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
  await helper.event("turn.finished", (params) => params.turnId === turnId);
  results.push(await window("after a turn (T3 and Codex running)", helper.pid));
  await helper.ok("shutdown");
  await helper.exited;
  results.push({ label: "after shutdown or idle exit", processes: [], rssMiB: 0, cpuPercent: 0 });
  console.log(JSON.stringify({ node: process.version, platform: `${process.platform}-${process.arch}`, windowSeconds: WINDOW_SECONDS, results }, null, 2));
} finally {
  helper.child.kill("SIGKILL");
  removeScratch(scratch);
}
