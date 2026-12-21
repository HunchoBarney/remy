import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar } from "../src/calendar.ts";
import { memorySql } from "./sqlite.ts";

test("manual quick-add checks for a provider copy even though the event is not Remy-authored", async () => {
  const calendar = new Calendar(memorySql());
  const start = Date.parse("2026-12-25T23:00:00Z");
  const event = { calendar: "googlecalendar:studio", title: "Guitar", start, end: start + 1_800_000 };
  let page: object = { items: [], nextPageToken: "more" };
  let creates = 0;
  const run = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "studio", accessRole: "owner" }] };
    if (tool === "GOOGLECALENDAR_EVENTS_LIST") return page;
    assert.equal(tool, "GOOGLECALENDAR_CREATE_EVENT");
    creates++;
    return { htmlLink: "https://calendar.example.test/event" };
  };
  const add = () => calendar.create(["googlecalendar"], run, event, "UTC", false, undefined, true, () => {});
  await assert.rejects(add(), /couldn't check all events/);
  page = { items: [{ id: "existing", summary: "Guitar", start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(event.end).toISOString() } }] };
  assert.equal((await add()).existing, true);
  assert.equal(creates, 0);
  page = { items: [] };
  assert.equal((await add()).verified, true);
  assert.equal(creates, 1);
});
