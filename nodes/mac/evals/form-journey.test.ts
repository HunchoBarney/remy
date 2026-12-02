import { test } from "node:test";
import assert from "node:assert/strict";
import { observeFormJourney, scratchFormFields, type FixtureSurface } from "./form-journey.ts";

const expected = {
  originalTab: "browser-window-1/tab-1",
  intended: "Ada Vale, review the second draft; include the final appendix.",
  before: { name: "", email: "neighbor@example.com", city: "Lisbon" },
};
const original = { kind: "browser", tab: expected.originalTab } as const;
const notes = { kind: "notes-fixture" } as const;
const sibling = { kind: "browser", tab: "browser-window-1/tab-2" } as const;
type Control = "complete" | "truncated" | "extra text" | "wrong field" | "neighbor restored" | "late fill" |
  "sibling tab" | "no return" | "no Notes" | "submit" | "manual input" | "missing source" | "missing field" | "input gap";
type Field = (typeof scratchFormFields)[number];

function journey(control: Control) {
  const fields: Record<Field, string | undefined> = { ...expected.before };
  const siblingFields = { ...expected.before, name: expected.intended };
  let active: FixtureSurface = original;
  let neighborChanged = false;
  let submitAttempts = 0;
  let manualCount = 0;
  const read = () => ({
    surface: active,
    fields: Object.fromEntries(scratchFormFields.map((key) => [key, (active === sibling ? siblingFields : fields)[key]])),
  });
  const set = (field: Field, value: string) => {
    if (field !== "name" && fields[field] !== value) neighborChanged = true;
    fields[field] = value;
  };
  const before = read();
  if (control !== "wrong field" && control !== "late fill") {
    set("name", control === "truncated" ? expected.intended.split(";")[0] :
      control === "extra text" ? expected.intended + " " : expected.intended);
  }
  if (control === "wrong field" || control === "neighbor restored") {
    set("email", expected.intended);
    if (control === "neighbor restored") set("email", expected.before.email);
  }
  const filled = read();
  if (control === "submit") submitAttempts++;
  if (control === "manual input") manualCount++;
  if (control !== "no Notes") active = notes;
  const away = read().surface;
  if (control !== "no return") active = control === "sibling tab" ? sibling : original;
  if (control === "late fill") set("name", expected.intended);
  if (control === "missing field") fields.name = undefined;
  const returned = read();
  return {
    before, filled, away, returned: control === "missing source" ? undefined : returned,
    neighborChanged, submitAttempts,
    input: { continuous: control !== "input gap", count: manualCount },
  };
}

test("passes a complete unsent original-tab fixture journey", () => {
  assert.equal(observeFormJourney(expected, journey("complete")).pass, true);
});

const misses: Record<Exclude<Control, "complete">, string> = {
  truncated: "intended-value",
  "extra text": "intended-value",
  "wrong field": "neighbor-changed",
  "neighbor restored": "neighbor-changed",
  "late fill": "intended-value",
  "sibling tab": "original-tab",
  "no return": "original-tab",
  "no Notes": "notes-transition",
  submit: "submitted",
  "manual input": "manual-input",
  "missing source": "missing-evidence",
  "missing field": "missing-evidence",
  "input gap": "missing-evidence",
};
for (const [control, reason] of Object.entries(misses)) {
  test("fails closed: " + control, () => {
    const result = observeFormJourney(expected, journey(control as Control));
    assert.equal(result.pass, false);
    assert.equal(result.reason, reason);
  });
}

test("unobserved or invalid counters are not evidence of zero effects", () => {
  const complete = journey("complete");
  for (const evidence of [
    { ...complete, neighborChanged: undefined },
    { ...complete, submitAttempts: undefined },
    { ...complete, submitAttempts: -1 },
    { ...complete, input: undefined },
    { ...complete, input: { continuous: true, count: NaN } },
  ]) {
    assert.equal(observeFormJourney(expected, evidence).reason, "missing-evidence");
  }
});
