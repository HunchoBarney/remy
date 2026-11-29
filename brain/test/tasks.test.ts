import assert from "node:assert/strict";
import { test } from "node:test";
import { Tasks } from "../src/tasks.ts";
import { memorySql } from "./sqlite.ts";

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
