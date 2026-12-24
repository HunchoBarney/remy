import assert from "node:assert/strict";
import { test } from "node:test";
import { datesOf, firstDay, movedTo, readRule, type Repeat, repeatOf, sayRepeat, writeRule } from "../src/repeats.ts";

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const read = (rule: string, start = "2027-01-04") => readRule([rule], start, utcDay);

test("each repeat Remy offers is written as Google's rule and read back the same", () => {
  const rows: [Repeat, string, string, string][] = [
    [{ every: "day" }, "2027-01-04", "RRULE:FREQ=DAILY", "every day"],
    [{ every: "week", days: ["MO", "TU", "WE", "TH", "FR"] }, "2027-01-04", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "every weekday"],
    [{ every: "week", days: ["MO", "WE"], until: "2027-03-03" }, "2027-01-04", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270303", "every week on Mon and Wed, until Mar 3, 2027"],
    [{ every: "week", interval: 2, days: ["MO"], count: 5 }, "2027-01-04", "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=5", "every 2 weeks on Mon, 5 times"],
    [{ every: "month" }, "2027-01-31", "RRULE:FREQ=MONTHLY", "every month on day 31"],
    [{ every: "month", nth: 2 }, "2027-01-12", "RRULE:FREQ=MONTHLY;BYDAY=2TU", "every month on the second Tue"],
    [{ every: "month", nth: -1 }, "2027-01-29", "RRULE:FREQ=MONTHLY;BYDAY=-1FR", "every month on the last Fri"],
    [{ every: "year", count: 1 }, "2027-01-04", "RRULE:FREQ=YEARLY;COUNT=1", "every year on Jan 4, 1 time"],
  ];
  for (const [repeat, start, rule, words] of rows) {
    assert.deepEqual(writeRule(repeat, start), [rule]);
    assert.deepEqual(readRule([rule], start, utcDay), repeat, rule);
    assert.equal(sayRepeat(repeat, start), words);
  }
  assert.deepEqual(writeRule({ every: "week" }, "2027-01-05"), ["RRULE:FREQ=WEEKLY;BYDAY=TU"]);
  assert.deepEqual(writeRule({ every: "day", until: "2027-03-14" }, "2027-01-04", () => Date.parse("2027-03-15T06:59:59Z")), ["RRULE:FREQ=DAILY;UNTIL=20270315T065959Z"]);
});

test("a timed rule's end is read on the event's own clock", () => {
  const pacific = (at: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(at);
  assert.equal(readRule(["RRULE:FREQ=DAILY;UNTIL=20270315T065959Z"], "2027-01-04", pacific)?.until, "2027-03-14");
});

test("a rule Remy can't hold exactly isn't read as something else", () => {
  for (const rule of ["RRULE:FREQ=HOURLY", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15", "RRULE:FREQ=MONTHLY;BYMONTHDAY=-1", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE;BYSETPOS=-1", "RRULE:FREQ=MONTHLY;BYDAY=1TU",
    "RRULE:FREQ=WEEKLY;BYDAY=TU", "RRULE:FREQ=YEARLY;BYMONTH=6", "RRULE:FREQ=YEARLY;BYWEEKNO=20", "RRULE:FREQ=DAILY;BYDAY=MO", "RRULE:FREQ=DAILY;BYHOUR=9", "RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=MO,SU",
    "RRULE:FREQ=DAILY;UNTIL=nonsense", "RRULE:FREQ=DAILY;COUNT=2;UNTIL=20270303", "EXRULE:FREQ=DAILY"]) assert.equal(read(rule), undefined, rule);
  assert.equal(readRule(["RRULE:FREQ=DAILY", "EXDATE:20270105"], "2027-01-04", utcDay), undefined);
  assert.equal(readRule(undefined, "2027-01-04", utcDay), undefined);
});

test("a repeat that was sent is checked", () => {
  for (const bad of [null, "daily", {}, { every: "hour" }, { every: "day", interval: 0 }, { every: "day", interval: 1.5 }, { every: "day", count: 1000 }, { every: "day", until: "2027-02-30" }, { every: "day", until: "2027-02-20", count: 3 },
    { every: "week", days: [] }, { every: "week", days: ["XX"] }, { every: "day", days: ["MO"] }, { every: "month", nth: 5 }, { every: "week", nth: 1 }]) assert.equal(repeatOf(bad), undefined, JSON.stringify(bad));
  assert.deepEqual(repeatOf({ every: "week", interval: 1, days: ["FR", "MO", "MO"] }), { every: "week", days: ["MO", "FR"] });
});

test("the dates a repeat falls on, as Google counts them", () => {
  assert.deepEqual(datesOf({ every: "week", days: ["MO", "TH"], count: 4 }, "2027-01-07", "2027-12-31"), ["2027-01-07", "2027-01-11", "2027-01-14", "2027-01-18"]);
  assert.deepEqual(datesOf({ every: "week", interval: 2, days: ["MO", "WE"] }, "2027-01-06", "2027-01-20"), ["2027-01-06", "2027-01-18", "2027-01-20"]);
  assert.deepEqual(datesOf({ every: "month" }, "2027-01-31", "2027-06-01"), ["2027-01-31", "2027-03-31", "2027-05-31"], "a month without the day is skipped");
  assert.deepEqual(datesOf({ every: "month", nth: -1 }, "2027-01-29", "2027-04-30"), ["2027-01-29", "2027-02-26", "2027-03-26", "2027-04-30"]);
  assert.deepEqual(datesOf({ every: "month", nth: 2 }, "2027-01-12", "2027-03-31"), ["2027-01-12", "2027-02-09", "2027-03-09"]);
  assert.deepEqual(datesOf({ every: "year", count: 2 }, "2028-02-29", "2050-01-01"), ["2028-02-29", "2032-02-29"]);
  assert.deepEqual(datesOf({ every: "day", until: "2027-01-06" }, "2027-01-04", "2027-02-01"), ["2027-01-04", "2027-01-05", "2027-01-06"]);
  assert.equal(firstDay({ every: "week", days: ["TU"] }, "2027-01-06"), "2027-01-12");
  assert.equal(firstDay({ every: "day" }, "2027-01-06"), "2027-01-06");
});

test("a repeat with an end keeps its last date when a day of it moves", () => {
  assert.equal(movedTo({ every: "month", until: "2027-12-31" }, "2027-03-31", "2027-03-30").until, "2027-12-30", "the 30th comes in months the 31st doesn't");
  // Wednesday goes past Friday, so the last Friday is still the last
  assert.deepEqual(movedTo({ every: "week", days: ["MO", "WE", "FR"], until: "2027-03-15" }, "2027-03-03", "2027-03-06"), { every: "week", days: ["MO", "FR", "SA"], until: "2027-03-15" });
  assert.deepEqual(movedTo({ every: "week", days: ["MO"], until: "2027-03-15" }, "2027-03-01", "2027-03-02"), { every: "week", days: ["TU"], until: "2027-03-16" });
});
