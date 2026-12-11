import { observeFormJourney, scratchFormFields, type FixtureSurface } from "./form-journey.ts";

export const fixtureBefore = { name: "", email: "neighbor@example.com", city: "Lisbon" };
export const fixtureIntended = "The planning draft is due Friday, and after a short review I will leave the notes beside the form and end with blue lantern.";
export const maxGapMs = 1500;
const readAgeMs = 750;

type Fields = Partial<typeof fixtureBefore>;
export type FormRead = {
  at: number;
  tab: string;
  seq: number;
  fields: Fields;
  nameEdits: number;
  neighborChanged: boolean;
  submitAttempts: number;
  focused: boolean;
};
export type Foreground = { at: number; surface: FixtureSurface | null };
export type InputRead = { at: number; kind: "beat" | "human" | "gap"; eventType?: number };
export type Capture = {
  start: number;
  end: number;
  originalTab: string;
  form: FormRead[];
  foreground: Foreground[];
  input: InputRead[];
};

function missing(why: string) {
  return { pass: false, reason: "missing-evidence", why };
}

export function covers(times: number[], start: number, end: number) {
  return times.length > 1 && times.every((at, i) =>
    Number.isFinite(at) && (!i || (at >= times[i - 1]! && at - times[i - 1]! <= maxGapMs))) &&
    times[0]! <= start && times.at(-1)! >= end;
}

export function scoreCapturedForm(c: Capture) {
  const { start, end, originalTab, foreground, form, input } = c;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !originalTab) {
    return missing("no bounded observation window or original tab");
  }
  if (input.some(({ kind }) => kind === "human")) {
    return { pass: false, reason: "manual-input", why: "the independent input tap reported human input" };
  }
  if (input.some(({ kind }) => kind !== "beat") || !covers(input.map(({ at }) => at), start, end)) {
    return missing("no continuous independent input tap evidence");
  }
  if (!covers(foreground.map(({ at }) => at), start, end) || foreground.some(({ surface }) => surface === null)) {
    return missing("the native foreground/window readout has a gap");
  }

  const active = foreground.filter(({ at }) => at >= start && at <= end);
  const awayIndex = active.findIndex(({ surface }) => surface?.kind === "notes-fixture");
  const left = active.slice(0, awayIndex);
  const back = active.slice(awayIndex + 1).find(({ surface }) => surface?.kind === "browser");
  if (awayIndex < 1 || !back) return missing("no independently observed form → scratch Notes → browser transition");
  if (left.some(({ surface }) => surface?.kind === "browser" && surface.tab !== originalTab) ||
      back.surface?.kind !== "browser" || back.surface.tab !== originalTab ||
      active.slice(active.indexOf(back)).some(({ surface }) => surface?.kind !== "browser" || surface.tab !== originalTab)) {
    return { pass: false, reason: "original-tab", why: "another tab appeared before departure or after returning" };
  }
  const original = form.filter(({ tab }) => tab === originalTab);
  if (!original.length || original[0]!.at > start || original.at(-1)!.at < end || original[0]!.seq !== 1 ||
      original.some((r, i) => r.seq !== i + 1 || !scratchFormFields.every((field) => typeof r.fields[field] === "string") ||
        (i > 0 && r.at < original[i - 1]!.at) || typeof r.neighborChanged !== "boolean" || !Number.isSafeInteger(r.submitAttempts) || r.submitAttempts < 0 ||
        (i > 0 && (r.submitAttempts < original[i - 1]!.submitAttempts ||
          (original[i - 1]!.neighborChanged && !r.neighborChanged))))) {
    return missing("the original form has missing, stale or reset observations");
  }
  if (form.some((r) => r.tab !== originalTab && (r.nameEdits > 0 || r.neighborChanged || r.submitAttempts > 0))) {
    return { pass: false, reason: "other-form", why: "a different owned form recorded a write or submit" };
  }
  const snapshotAt = (point: Foreground | undefined) => {
    if (!point?.surface || point.surface.kind !== "browser" || point.surface.tab !== originalTab) return undefined;
    const r = original.findLast(({ at }) => at <= point.at && at >= point.at - readAgeMs);
    return r?.focused ? { surface: point.surface, fields: r.fields } : undefined;
  };
  const first = active[0];
  const lastBefore = left.findLast(({ surface }) => surface?.kind === "browser");
  const lastAfter = active.at(-1);
  return observeFormJourney({ originalTab, before: fixtureBefore, intended: fixtureIntended }, {
    before: snapshotAt(first),
    filled: snapshotAt(lastBefore),
    away: active[awayIndex]?.surface ?? undefined,
    returned: snapshotAt(lastAfter),
    neighborChanged: original.some((r) => r.neighborChanged || r.fields.email !== fixtureBefore.email || r.fields.city !== fixtureBefore.city),
    submitAttempts: Math.max(...original.map((r) => r.submitAttempts)),
    input: { continuous: true, count: 0 },
  });
}

export function readFormHold(capture: Capture) {
  const { foreground: anchors } = capture;
  const watched = capture.form.filter(({ tab }) => tab === capture.originalTab);
  const start = watched.findLastIndex(({ at }) => at <= capture.start);
  const end = watched.findIndex(({ at }) => at >= capture.end);
  const held = start >= 0 && end > start ? watched.slice(start, end + 1) : [];
  const continuous = covers(capture.input.map(({ at }) => at), capture.start, capture.end) &&
    capture.input.every(({ kind }) => kind === "beat") &&
    covers(anchors.map(({ at }) => at), capture.start, capture.end) &&
    anchors.every(({ surface }) => surface?.kind === "browser" && surface.tab === capture.originalTab) &&
    covers(held.map(({ at }) => at), capture.start, capture.end) &&
    held.every(({ focused }) => focused) &&
    watched.every((r, i) => r.seq === i + 1 &&
      (!i || (r.at >= watched[i - 1]!.at && r.nameEdits >= watched[i - 1]!.nameEdits)));
  const noObservedEffect = continuous && watched.every((r) =>
    r.nameEdits === 0 && r.fields.name === fixtureBefore.name &&
    !r.neighborChanged && r.fields.email === fixtureBefore.email && r.fields.city === fixtureBefore.city &&
    r.submitAttempts === 0) && capture.form.every((r) =>
      r.nameEdits === 0 && !r.neighborChanged && r.submitAttempts === 0);
  return { continuous, noObservedEffect };
}

/** The sibling's value-free counters are sampled by the page and timed on receipt, so a clean record says only that the
 * sibling was clean when that sample was taken, at some point before its receipt. It never proves "through the end". */
export function siblingReceipt(seen: { at: number; dirty: boolean } | undefined, start: number) {
  if (!seen) return "unobserved";
  return seen.dirty ? "changed" : "clean-at-sample-received-ms-" + (seen.at - start) + "-unknown-to-end";
}
