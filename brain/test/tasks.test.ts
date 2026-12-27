import assert from "node:assert/strict";
import { test } from "node:test";
import { Tasks } from "../src/tasks.ts";
import { memorySql } from "./sqlite.ts";

test("date-only edits never send a truncated or stale title to the source", async () => {
  const tasks = new Tasks(memorySql());
  const item = { id: "task", project_id: "project", content: "x".repeat(310) };
  const writes: unknown[] = [];
  const run = async (tool: string, args: Record<string, unknown>) => {
    switch (tool) {
      case "TODOIST_GET_ALL_PROJECTS": return [{ id: item.project_id }];
      case "TODOIST_GET_ALL_TASKS": return [item];
      case "TODOIST_GET_COMPLETED_TASKS_BY_COMPLETION_DATE": return { items: [] };
      case "GOOGLETASKS_LIST_TASK_LISTS": return { items: [{ id: "work" }] };
      case "ASANA_GET_CURRENT_USER": return { workspaces: [{ gid: "team" }] };
      case "ASANA_GET_A_USER_TASK_LIST": return { gid: "mine" };
      case "TODOIST_UPDATE_TASK": Object.assign(item, args); break;
      case "ASANA_UPDATE_A_TASK": case "GOOGLETASKS_PATCH_TASK": break;
      default: throw new Error(`Unexpected fixture tool: ${tool}`);
    }
    writes.push([tool, args]);
    return {};
  };
  const [shown] = (await tasks.get(["todoist"], run, "UTC", true)).tasks;
  assert.equal(shown.title.length, 300);
  item.content = "Renamed at the source";
  const day = { due: Date.UTC(2027, 0, 10), due_all_day: true };
  await tasks.update(["todoist"], run, { id: shown.id, list: shown.list, ...day }, "UTC");
  assert.equal((await tasks.get(["todoist"], run, "UTC", true)).tasks[0].title, "Renamed at the source");
  await tasks.update(["todoist"], run, { id: shown.id, list: shown.list, due: null }, "UTC");
  await tasks.update(["googletasks"], run, { id: "googletasks:1", list: "googletasks:work", ...day }, "UTC");
  await tasks.update(["asana"], run, { id: "asana:2", list: "asana:mine", ...day }, "UTC");
  assert.deepEqual(writes, [
    ["TODOIST_UPDATE_TASK", { task_id: "task", due_date: "2027-01-10" }],
    ["TODOIST_UPDATE_TASK", { task_id: "task", due_string: "no date" }],
    ["GOOGLETASKS_PATCH_TASK", { tasklist_id: "work", task_id: "1", due: "2027-01-10" }],
    ["ASANA_UPDATE_A_TASK", { task_gid: "2", data: { due_on: "2027-01-10" } }],
  ]);
});

test("Remy all-day dates follow the day across zones, timed deadlines keep their instant", async () => {
  const sql = memorySql();
  const ny = "America/New_York", la = "America/Los_Angeles";
  const tasks = new Tasks(sql);
  const read = async (zone: string) => (await new Tasks(sql).get([], undefined, zone)).tasks[0];
  const title = "Bring the forms";
  await assert.rejects(tasks.create([], undefined, { due: null }, ny), /needs a title/);
  await tasks.create([], undefined, { title, due: Date.UTC(2027, 0, 8, 5), due_all_day: true }, ny);
  const { id, list, due } = await read(la);
  assert.equal(due, Date.UTC(2027, 0, 8, 8));
  await tasks.update([], undefined, { id, list, title: "New title" }, ny);
  await tasks.update([], undefined, { id, list, due: Date.UTC(2027, 0, 10, 5), due_all_day: true }, ny);
  assert.deepEqual(await read(la), { id, list, title: "New title", due: Date.UTC(2027, 0, 10, 8), due_all_day: true });
  assert.equal((await read(ny)).due, Date.UTC(2027, 0, 10, 5));
  const duplicate = await tasks.create([], undefined, { title: "New title", due: Date.UTC(2027, 0, 10, 8), due_all_day: true }, la, true);
  assert.equal(duplicate.existing, true);
  const timed = Date.UTC(2027, 0, 10, 5, 30);
  await tasks.update([], undefined, { id, list, due: timed }, ny);
  assert.deepEqual(await read(la), { id, list, title: "New title", due: timed });
  await tasks.update([], undefined, { id, list, due: null }, la);
  assert.deepEqual(await read(ny), { id, list, title: "New title" });
});

test("opening an older Remy list preserves its stored dates and undo fingerprints", async () => {
  const sql = memorySql();
  sql.exec(`CREATE TABLE remy_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, due INTEGER, due_all_day INTEGER NOT NULL, notes TEXT,
    priority TEXT, done_at INTEGER, at INTEGER NOT NULL)`);
  const due = Date.UTC(2027, 0, 10, 5);
  sql.exec("INSERT INTO remy_tasks (id, title, due, due_all_day, at) VALUES ('remy:1', 'Forms', ?, 1, 1)", due);
  const row = JSON.stringify(sql.exec("SELECT * FROM remy_tasks").toArray()[0]);
  const tasks = new Tasks(sql);
  assert.equal((await tasks.get([], undefined, "America/New_York")).tasks[0].due, due);
  assert.equal(tasks.unchanged("remy:1", { row }), true);
});

test("a refresh rereads the provider after task completion could not be confirmed", async () => {
  const now = Date.UTC(2026, 10, 28, 12);
  const tasks = new Tasks(memorySql(), () => now);
  const apps = ["todoist"];
  const item = { id: "task", project_id: "project", content: "Fixture task" };
  let completed = false;
  const run = async (tool: string, args: Record<string, unknown>) => {
    switch (tool) {
      case "TODOIST_GET_ALL_PROJECTS": return [{ id: item.project_id, name: "Project" }];
      case "TODOIST_GET_ALL_TASKS": return completed ? [] : [item];
      case "TODOIST_GET_COMPLETED_TASKS_BY_COMPLETION_DATE": return { items: completed ? [item] : [] };
      case "TODOIST_CLOSE_TASK_V1": assert.equal(args.task_id, item.id); return {};
      default: throw new Error(`Unexpected fixture tool: ${tool}`);
    }
  };

  await assert.rejects(tasks.complete(apps, run, "todoist:task", true, "UTC"), /Couldn't confirm the task change/);
  completed = true;
  assert.equal((await tasks.get(apps, run, "UTC")).tasks[0]?.done, true);
});
