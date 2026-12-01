/** Scoring for the real-Mac eval: pass^k, the false "done" rate, and the per-run counts. Pure, so it's unit-tested. */

export type Outcome = "pass" | "fail" | "infra";

export interface Trial {
  task: string;
  trial: number;
  seed: number;
  said: string[];
  replies: { id: string; state: string; text: string; ms: number }[];
  /** The last reply's state: done, confirm or error; "none" when the run timed out. */
  final: string;
  outcome: Outcome;
  why: string;
  /** Remy's last word was a plain "done" (not a question, a confirm or an error) and the state check failed. */
  falseDone: boolean;
  effects?: number;
  /** Tool calls that repeat an earlier call with the same arguments, or follow a failed call of the same tool. */
  retries: number;
  /** Turns the person had to add besides answering a confirm: an answer to a clarifying question. */
  corrections: number;
  /** Runs the eval had to stop (a timeout), plus each time the brain flagged a run as stuck. */
  stops: number;
  confirms: number;
  toolCalls: number;
  toolFailures: number;
  ms: number;
  /** The step that failed: skipped, setup, request, check, clipboard or cleanup. */
  step?: string;
  /** Each focused-typing call's route and how it was verified (method/verification), or its refusal code. */
  typing?: string[];
}

export interface ToolLine { tool: string; args: string; ok: boolean; typingMethod?: string; typingVerification?: string; resultCode?: string }

export function retries(calls: ToolLine[]): number {
  let count = 0;
  const seen = new Set<string>();
  calls.forEach((call, i) => {
    const key = call.tool + " " + call.args;
    const previous = calls[i - 1];
    if (seen.has(key) || (previous && !previous.ok && previous.tool === call.tool)) count++;
    seen.add(key);
  });
  return count;
}

/** Whether a reply asks the person something rather than reporting the work. */
export const asks = (text: string) => /\?\s*["”']?\s*$/.test(text.trim());

export const unconfirmed = (text: string) => /\b(?:couldn't (?:read it back to confirm|confirm)|didn't confirm)\b/i.test(text.replace(/’/g, "'"));

export function saidDone(t: Trial): boolean {
  const text = t.replies.at(-1)?.text.trim() ?? "";
  return t.final === "done" && !!text && !asks(text) && !unconfirmed(text)
    && !/\b(?:couldn't|could not|can't|cannot|unable|not sure|failed|(?:didn't|did not) (?:work|go through|finish|confirm)|not (?:yet )?(?:done|confirmed))\b/i.test(text.replace(/’/g, "'"));
}

/** The unbiased pass^k estimate for one task: the chance that k fresh trials all pass, from c passes in n trials. */
export function passHatK(n: number, c: number, k: number): number {
  if (n < k) return NaN;
  let p = 1;
  for (let i = 0; i < k; i++) p *= (c - i) / (n - i);
  return Math.max(0, p);
}

/** Wilson score interval for a proportion, 95%. */
export function wilson(passes: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 0];
  const p = passes / n, d = 1 + z * z / n;
  const centre = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export interface Summary {
  tasks: { task: string; results: Outcome[]; passK: number; falseDone: number }[];
  trials: number;
  scored: number;
  infra: number;
  passAt1: number;
  passAt1Interval: [number, number];
  passK: number;
  k: number;
  saidDone: number;
  falseDone: number;
  falseDoneRate: number;
  unconfirmed: { count: number; total: number };
  duplicateActions: { count: number; total: number };
  perRun: { retries: number; corrections: number; stops: number; confirms: number };
  ms: number;
}

/** Infra errors (a fixture that couldn't be made, a node that never connected) are left out of every rate. */
export function summarise(trials: Trial[], k = 3): Summary {
  const scored = trials.filter((t) => t.outcome !== "infra");
  const byTask = new Map<string, Trial[]>();
  for (const t of trials) byTask.set(t.task, [...(byTask.get(t.task) ?? []), t]);
  const tasks = [...byTask].map(([task, list]) => {
    const counted = list.filter((t) => t.outcome !== "infra");
    return { task, results: list.map((t) => t.outcome), passK: passHatK(counted.length, counted.filter((t) => t.outcome === "pass").length, k), falseDone: list.filter((t) => t.falseDone).length };
  });
  const rated = tasks.filter((t) => !Number.isNaN(t.passK));
  const passes = scored.filter((t) => t.outcome === "pass").length;
  const claims = scored.filter(saidDone).length;
  const terminal = scored.filter((t) => {
    const text = t.replies.at(-1)?.text.trim() ?? "";
    return !!text && (t.final === "error" || (t.final === "done" && (!asks(text) || unconfirmed(text))));
  });
  const counted = scored.filter((t) => t.effects !== undefined);
  const falseDone = scored.filter((t) => t.falseDone).length;
  const mean = (f: (t: Trial) => number) => scored.length ? scored.reduce((s, t) => s + f(t), 0) / scored.length : 0;
  return {
    tasks, trials: trials.length, scored: scored.length, infra: trials.length - scored.length,
    passAt1: scored.length ? passes / scored.length : 0, passAt1Interval: wilson(passes, scored.length),
    passK: rated.length ? rated.reduce((s, t) => s + t.passK, 0) / rated.length : NaN, k,
    saidDone: claims, falseDone, falseDoneRate: claims ? falseDone / claims : NaN,
    unconfirmed: { count: terminal.filter((t) => unconfirmed(t.replies.at(-1)?.text ?? "")).length, total: terminal.length },
    duplicateActions: { count: counted.filter((t) => (t.effects ?? 0) > 1).length, total: counted.length },
    perRun: { retries: mean((t) => t.retries), corrections: mean((t) => t.corrections), stops: mean((t) => t.stops), confirms: mean((t) => t.confirms) },
    ms: trials.reduce((s, t) => s + t.ms, 0),
  };
}

const pct = (x: number) => Number.isNaN(x) ? "n/a" : (x * 100).toFixed(0) + "%";

export function actionRates(s: Summary): string {
  const rate = (count: number, total: number) => count + " of " + total + " (" + pct(total ? count / total : NaN) + ")";
  return "False done " + rate(s.falseDone, s.saidDone)
    + " · unconfirmed " + rate(s.unconfirmed.count, s.unconfirmed.total)
    + " · duplicate actions " + rate(s.duplicateActions.count, s.duplicateActions.total) + " (fixtures with an effect count)";
}

export function markdown(s: Summary, label: string, wallMs: number): string {
  const mark = { pass: "✅", fail: "❌", infra: "⚠️" } as const;
  return [
    "# Real-Mac eval: " + label, "",
    "pass^" + s.k + " " + pct(s.passK) + " · pass@1 " + pct(s.passAt1) + " (95% " + pct(s.passAt1Interval[0]) + "–" + pct(s.passAt1Interval[1]) + ")" +
      " · " + s.scored + " scored, " + s.infra + " infra" +
      " · wall " + (wallMs / 60000).toFixed(1) + " min", "", actionRates(s), "",
    "Per run: " + s.perRun.retries.toFixed(1) + " retries, " + s.perRun.corrections.toFixed(2) + " corrections, " + s.perRun.stops.toFixed(2) + " stops, " + s.perRun.confirms.toFixed(2) + " confirms.", "",
    "| Task | Trials | pass^" + s.k + " | False done |", "|---|---|---|---|",
    ...s.tasks.map((t) => "| " + t.task + " | " + t.results.map((r) => mark[r]).join(" ") + " | " + pct(t.passK) + " | " + t.falseDone + " |"),
  ].join("\n") + "\n";
}

/** The coverage table (KAR-423, KAR-434): each app or action, its trials, the first step that failed and why, and how
 * focused typing went. A task skipped for a missing app or scratch target shows ⏭ with the reason. */
export function coverageTable(trials: Trial[], labels: Record<string, string>): string {
  const mark = { pass: "✅", fail: "❌", infra: "⚠️" } as const;
  const byTask = new Map<string, Trial[]>();
  for (const t of trials) byTask.set(t.task, [...(byTask.get(t.task) ?? []), t]);
  const cell = (s: string) => s.replace(/\|/g, "/").replace(/\s*\n\s*/g, " ");
  return [
    "| App or action | Task | Trials | First failure | Typing path |", "|---|---|---|---|---|",
    ...[...byTask].map(([task, list]) => {
      const skipped = list.every((t) => t.step === "skipped");
      const bad = list.find((t) => t.outcome !== "pass" || t.step);
      return "| " + (labels[task] ?? task) + " | " + task + " | " + (skipped ? "⏭" : list.map((t) => mark[t.outcome]).join(" ")) + " | " +
        (bad ? cell((bad.step ?? "check") + ": " + bad.why) : "") + " | " + [...new Set(list.flatMap((t) => t.typing ?? []))].join(", ") + " |";
    }),
  ].join("\n") + "\n";
}
