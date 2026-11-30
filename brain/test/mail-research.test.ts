import assert from "node:assert/strict";
import { test } from "node:test";
import type OpenAI from "openai";
import { annotatedResearch, MAIL_PROFILE, MAIL_RESEARCH, MAIL_SOURCES } from "../evals/mail-cases.ts";
import { gradeMailSources } from "../evals/mail-source-grades.ts";
import { classifyMail } from "../src/mail-actions.ts";
import { departureFromQuote, quotedDeparture, researchMail, type ResearchItem } from "../src/mail-research.ts";

const items: ResearchItem[] = [
  { intent: "travel", details: MAIL_RESEARCH.travel },
  { intent: "bill", details: MAIL_RESEARCH.bill },
  { intent: "delivery", details: MAIL_RESEARCH.delivery },
];
const targets = [{ intent: "travel" as const, n: 0 }];
const clientFor = (create: (request: OpenAI.Responses.ResponseCreateParams) => unknown) =>
  ({ responses: { create: async (request: OpenAI.Responses.ResponseCreateParams) => create(request) } }) as unknown as OpenAI;

test("mail research uses one hosted search and keeps citations with their facts", async () => {
  let calls = 0;
  const results = await researchMail(clientFor((request) => {
    calls++;
    assert.equal(request.model, "gpt-6.2-sol");
    assert.deepEqual(request.tools, [{ type: "web_search", search_context_size: "low" }]);
    assert.equal(request.include, undefined);
    assert.equal(request.max_tool_calls, undefined);
    const input = JSON.parse(String(request.input).split("\n")[1]);
    assert.deepEqual(input, { targets: [{ n: 0,
      entry: { passport: MAIL_PROFILE.passport, destinationCountry: "GB", purpose: "tourism" },
      forecast: { arrivalAirport: "LHR", firstDay: "2026-12-05", lastDay: "2026-12-08" },
      timing: { airline: MAIL_SOURCES.checkin, departureAirport: "YVR", arrivalAirport: "LHR", crossBorder: true },
      drive: { airport: "YVR", fromCity: MAIL_PROFILE.fromCity, airportSite: MAIL_SOURCES.drive },
    }] });
    return annotatedResearch(targets);
  }), items, MAIL_PROFILE);
  assert.equal(calls, 1);
  assert.deepEqual(results[0].facts.map((fact) => fact.sources.map(({ url }) => url)), [
    [MAIL_SOURCES.entry], [MAIL_SOURCES.forecast], [MAIL_SOURCES.cutoff, MAIL_SOURCES.drive], [MAIL_SOURCES.checkin],
  ]);
  assert.match(results[0].facts[2].text, /Fri,? 3:00\s*PM/);
  assert.equal(results[0].checkInAt, "2026-12-04T02:30:00.000Z");
  assert.deepEqual(results[1].facts[0].sources, [{ url: "https://app.bchydro.com/accounts-billing/bill-payment.html" }]);
  assert.deepEqual(results[2].facts[0].sources, [{ url: MAIL_SOURCES.tracking }]);
  assert.deepEqual(gradeMailSources("flight", results[0].facts), {
    verified: ["entry", "forecast", "leaveBy", "checkIn"], fallback: [], invalid: [],
  });
});

test("uncited, malformed and wrong-domain flight results only produce honest fallback", async () => {
  const lines = [
    ["@0|entry|-|Canada passport holders need an ETA for tourism.", "https://gov.uk.example.org/travel"],
    ["@0|forecast|oops|Pack shorts: hot in London from 2026-12-05 to 2026-12-08.", MAIL_SOURCES.forecast],
    ["@0|forecast|-|Pack shorts: hot in London from 2026-12-05 to 2026-12-08.", undefined],
    ["@0|cutoff|999|Air Canada recommends you arrive 999 minutes before departure.", MAIL_SOURCES.cutoff],
    ["@0|drive|30|Allow 30 minutes to drive from Downtown Vancouver to YVR.", "https://www.yvr.ca.example.org/transportation"],
    ["@0|checkin|24|Check-in opens 24 hours before departure for YVR to LHR.", "https://www.aircanada.com.example.org/check-in"],
    ["@9|checkin|24|Check-in opens 24 hours before departure for YVR to LHR.", MAIL_SOURCES.checkin],
  ] as const;
  let text = "";
  const annotations = [];
  for (const [line, url] of lines) {
    const start_index = text.length + line.split("|", 3).join("|").length + 1;
    text += line;
    if (url) annotations.push({ type: "url_citation", start_index, end_index: text.length, url });
    text += "\n";
  }
  const [result] = await researchMail(clientFor(() => ({
    status: "completed", output: [{ type: "message", content: [{ type: "output_text", text, annotations }] }],
  })), [items[0]], MAIL_PROFILE);
  assert.equal(result.checkInAt, undefined);
  assert.equal(result.facts.length, 4);
  assert.ok(result.facts.every(({ text }) => /^I couldn’t verify/.test(text)));
  assert.deepEqual(gradeMailSources("flight", result.facts), {
    verified: [], fallback: ["entry", "forecast", "leaveBy", "checkIn"], invalid: [],
  });
});

test("cited forecast packing needs an actual condition and treats overcast as valid", async () => {
  const overcast = "London stays overcast from 2026-12-05 to 2026-12-08; pack a light shell.";
  const incomplete = [
    "I could not verify rain in London for 2026-12-05 to 2026-12-08; pack layers anyway.",
    "The 2026-12-05 to 2026-12-08 weather is unverified and may be cold; pack layers.",
    "For 2026-12-05 to 2026-12-08, pack a rain jacket.",
    "London stays overcast on 2026-12-05; pack a light shell.",
    "London is usually rainy from 2026-12-05 to 2026-12-08; pack a rain jacket.",
    "Rain from 2026-12-05 to 2026-12-08; pack a rain jacket. The forecast doesn’t cover those dates.",
    "Rain in London on 2026-12-04; pack a rain jacket for 2026-12-05 to 2026-12-08.",
    "Rain in London from 12026-12-05 to 2026-12-08; pack a rain jacket.",
    overcast + " A small folding umbrella is easy to carry.".repeat(4) + " The forecast doesn’t cover those dates.",
  ];
  for (const claim of [overcast, ...incomplete]) {
    const prefix = "@0|forecast|-|";
    const text = prefix + claim;
    const [result] = await researchMail(clientFor(() => ({
      status: "completed", output: [{ type: "message", content: [{ type: "output_text", text,
        annotations: [{ type: "url_citation", start_index: prefix.length, end_index: text.length, url: MAIL_SOURCES.forecast }],
      }] }],
    })), [items[0]], MAIL_PROFILE);
    const grade = gradeMailSources("flight", result.facts);
    assert.deepEqual(grade.invalid, []);
    if (claim === overcast) {
      assert.deepEqual(result.facts[1], { text: overcast, sources: [{ url: MAIL_SOURCES.forecast }] });
      assert.deepEqual(grade.verified, ["forecast"]);
    } else {
      assert.match(result.facts[1].text, /^I couldn’t verify a forecast/);
      assert.ok(grade.fallback.includes("forecast"));
      assert.ok(gradeMailSources("flight", [{ text: claim, sources: [{ url: MAIL_SOURCES.forecast }] }]).invalid.includes("forecast"));
    }
  }
});

test("bills and deliveries never trigger public research and only mapped providers get a payment or tracking link", async () => {
  assert.equal((await researchMail(clientFor(() => assert.fail("Bills and deliveries are not searched")), items.slice(1), MAIL_PROFILE))
    .filter(({ facts }) => facts[0].sources.length === 1).length, 2);
  const unknown = [items[1], items[2]].map((item, n) => ({ ...item, details: { ...item.details, company: n ? "Unknown Example" : "constructor" } }));
  const results = await researchMail(clientFor(() => assert.fail("Unknown providers must not trigger research")), unknown, MAIL_PROFILE);
  assert.deepEqual(results.map(({ facts }) => facts), [
    [{ text: "I couldn’t verify the biller’s payment page.", sources: [] }],
    [{ text: "I couldn’t verify a carrier tracking page.", sources: [] }],
  ]);
});

test("a search source list does not establish a citation on an individual claim", async () => {
  const [result] = await researchMail(clientFor((request) => {
    assert.deepEqual(request.include, ["web_search_call.action.sources"]);
    assert.equal(request.max_tool_calls, 1);
    const text = `@0|entry|-|Canadian passport holders need an ETA for tourism.|${MAIL_SOURCES.entry}\n@0|forecast|-|Pack shorts; it will be hot.|${MAIL_SOURCES.forecast}`;
    return { status: "completed", output: [
      { type: "web_search_call", action: { type: "search", sources: [{ type: "url", url: MAIL_SOURCES.entry }] } },
      { type: "message", content: [{ type: "output_text", text, annotations: [] }] },
    ] };
  }), [items[0]], MAIL_PROFILE, undefined, true);
  assert.match(result.facts[0].text, /^I couldn’t verify the entry rules/);
  assert.match(result.facts[1].text, /^I couldn’t verify a forecast/);
});

test("lookup withholds unsupported passport, private city, unstructured airport and invalid itinerary dates", async () => {
  const item = { ...items[0], details: { ...items[0].details, crossBorder: null,
    arrivalAirport: "123 Example Street", firstDay: "2026-02-31", departureQuote: "PRIVATE",
  } };
  await researchMail(clientFor((request) => {
    const input = JSON.parse(String(request.input).split("\n")[1]);
    assert.deepEqual(input, { targets: [{ n: 0, timing: { airline: MAIL_SOURCES.checkin, departureAirport: "YVR", crossBorder: null } }] });
    return annotatedResearch([], true);
  }), [item], { ...MAIL_PROFILE, fromCity: "42 Private Street" });
});

test("departure must match the email's actual date, local clock and explicit time zone", () => {
  const value = MAIL_RESEARCH.travel.departure;
  const quote = MAIL_RESEARCH.travel.departureQuote;
  const mail = `Departing ${quote} from YVR. Your itinerary is confirmed.`;
  assert.equal(quotedDeparture(value, quote, mail), true);
  assert.equal(quotedDeparture("2026-12-04T21:30:00-05:00", quote, mail), false);
  assert.equal(quotedDeparture("2026-12-04T19:30:00-08:00", quote, mail), false);
  assert.equal(quotedDeparture(value, quote.replace(" PST", ""), mail), false);
  assert.equal(quotedDeparture(value, "Your itinerary is confirmed", mail), false);
});

test("a null classifier timestamp can be recovered from one explicit outbound quote only", () => {
  const quote = MAIL_RESEARCH.travel.departureQuote;
  assert.equal(departureFromQuote(quote, `Confirmed outbound flight on ${quote} from YVR.`, "YVR"), MAIL_RESEARCH.travel.departure);
  for (const mail of [
    `Outbound: ${quote}; return: ${quote}.`,
    `Confirm online check-in on ${quote}.`,
    `Return flight departs ${quote}.`,
    `Previous outbound: ${quote}.`,
    `Airline never confirmed your outbound flight on ${quote}.`,
    `Outbound: ${quote}ish.`,
  ]) {
    assert.equal(departureFromQuote(quote, mail, "YVR"), undefined, mail);
  }
  for (const unsafe of [
    quote.replace(" PST", ""), "Feb 31, 2026: 6:30 pm PST", quote.replace("PST", "CST"),
    "Dec 4, 2026: 6:30 pm +1260", "2026-12-04T18:30:00+23:00",
  ]) assert.equal(departureFromQuote(unsafe, `Outbound: ${unsafe}.`, "YVR"), undefined, unsafe);
  assert.equal(departureFromQuote(quote, `Outbound: ${quote}.`, "MNL"), undefined);
  const utc = quote.replace("PST", "UTC");
  assert.equal(departureFromQuote(utc, `Outbound: ${utc}+05:30.`, null), undefined);
  const offset = quote.replace("PST", "+05:30");
  assert.equal(departureFromQuote(offset, `Outbound: ${offset}.`, null), "2026-12-04T18:30:00+05:30");
});

test("classification recovers only a null departure, never a conflicting or blank model timestamp", async () => {
  const research = MAIL_RESEARCH.travel;
  const item = { id: "gmail:demo", thread: "demo", from: { name: "Example airline" }, subject: "Your flight", at: 0,
    text: `Confirmed outbound flight on ${research.departureQuote} from YVR.`, canReply: false };
  const departures = [null, research.departure, "2026-12-04T18:00:00-08:00", ""];
  const verdicts = await Promise.all(departures.map(async (departure) => (await classifyMail(clientFor(() => ({
    status: "completed", output_text: JSON.stringify({
      emails: [{ n: 0, intent: "travel", actions: ["calendar"], reply_expected: false, summary: "Travel fixture.",
        research: { ...research, departure } }],
    }),
  })), [item], "2026-12-01", undefined, true))[0]));
  assert.deepEqual(verdicts.map((verdict) => verdict?.research?.departure), [research.departure, research.departure, null, null]);
  assert.ok(verdicts.every((verdict) => verdict?.research?.departureQuote === undefined));
});

test("generic check-in guidance is not an itinerary opening; wrong amounts and adjacent citations are rejected", async () => {
  const checkin = "@0|checkin|24|Air Canada online check-in opens 24 hours before departure";
  const route = `${checkin} for YVR to LHR.`;
  const found = async (text: string, start_index: number, end_index: number, trip = items[0]) => (await researchMail(clientFor(() => ({
    status: "completed", output: [{ type: "message", content: [{ type: "output_text", text,
      annotations: [{ type: "url_citation", start_index, end_index, url: MAIL_SOURCES.checkin }],
    }] }],
  })), [trip], MAIL_PROFILE))[0];
  const start = "@0|checkin|24|".length;
  const generic = await found(checkin, start, checkin.length);
  assert.match(generic.facts.at(-1)!.text, /opens 24 hours/);
  assert.equal(generic.checkInAt, undefined);
  for (const result of [
    await found(route.replace("|24|", "|48|"), start, route.length),
    await found(route, 0, route.length),
    await found(route + "\nSome other claim", start, route.length + 1),
  ]) {
    assert.match(result.facts.at(-1)!.text, /^I couldn’t verify when online check-in opens/);
    assert.equal(result.checkInAt, undefined);
  }
  assert.equal((await found(route, start, route.length, { ...items[0], details: { ...items[0].details, departure: null } })).checkInAt, undefined);
  assert.equal((await found(route, start, route.length)).checkInAt, "2026-12-04T02:30:00.000Z");
});
