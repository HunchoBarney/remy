import type { Check } from "./tasks.ts";

export const scratchFormFields = ["name", "email", "city"] as const;
type FormValues = Record<(typeof scratchFormFields)[number], string>;

export type FixtureSurface = { kind: "browser"; tab: string } | { kind: "notes-fixture" } | { kind: "other" };
type Snapshot = { surface: FixtureSurface; fields: Partial<FormValues> };
type Expectation = { originalTab: string; before: FormValues; intended: string };

type FixtureEvidence = {
  before?: Snapshot;
  filled?: Snapshot;
  away?: FixtureSurface;
  returned?: Snapshot;
  neighborChanged?: boolean;
  submitAttempts?: number;
  input?: { continuous: boolean; count: number };
};

const isOriginalTab = (surface: FixtureSurface, expected: Expectation) =>
  surface.kind === "browser" && surface.tab === expected.originalTab;

function miss(reason: string, why: string) {
  return { pass: false, reason, why };
}

export function observeFormJourney(expected: Expectation, evidence: FixtureEvidence): Check & { reason?: string } {
  const { before, filled, away, returned, neighborChanged, submitAttempts, input } = evidence;
  if (!before || !filled || !away || !returned || typeof neighborChanged !== "boolean" ||
      typeof submitAttempts !== "number" || !Number.isSafeInteger(submitAttempts) || submitAttempts < 0 ||
      input?.continuous !== true || !Number.isSafeInteger(input.count) || input.count < 0) {
    return miss("missing-evidence", "the fixture journey or a continuous counter could not be read");
  }
  if (![before, filled, returned].every(({ surface }) => isOriginalTab(surface, expected))) {
    return miss("original-tab", "the original fixture tab was not active at each browser checkpoint");
  }
  if (away.kind !== "notes-fixture") return miss("notes-transition", "the Notes stand-in was not observed in front");
  if (scratchFormFields.some((field) => [before, filled, returned].some(({ fields }) => typeof fields[field] !== "string"))) {
    return miss("missing-evidence", "an exact scratch field value could not be read");
  }
  if (scratchFormFields.some((field) => before.fields[field] !== expected.before[field]) || expected.before.name === expected.intended) {
    return miss("wrong-start", "the scratch form did not start from the expected values");
  }
  if (neighborChanged || scratchFormFields.some((field) =>
    field !== "name" && (filled.fields[field] !== expected.before[field] || returned.fields[field] !== expected.before[field]))) {
    return miss("neighbor-changed", "a neighboring scratch field changed");
  }
  if (filled.fields.name !== expected.intended || returned.fields.name !== expected.intended) {
    return miss("intended-value", "the full intended value was not present before leaving and after returning");
  }
  if (submitAttempts !== 0) return miss("submitted", "the fixture recorded a submit attempt");
  if (input.count !== 0) return miss("manual-input", "the fixture recorded manual input");
  return { pass: true, why: "the fixture held the exact unsent value before and after returning to the original tab, with no other changes or manual input" };
}
