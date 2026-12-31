export interface Grade { pass: boolean | null; why: string }
export type GradeStatus = "graded" | "unavailable" | "skipped" | "error";
export interface Assessment { status: GradeStatus; score: number | null }

export function judgeGrades(judgment: unknown, words: number): Record<string, Grade> {
  const j = judgment as (Record<string, { pass?: unknown; score?: unknown; why?: unknown } | undefined> | null);
  const { intent, coverage, proposal, quality } = j ?? {};
  if (typeof intent?.pass !== "boolean" || typeof intent.why !== "string"
      || (typeof coverage?.pass !== "boolean" && coverage?.pass !== null) || typeof coverage.why !== "string"
      || (typeof proposal?.pass !== "boolean" && proposal?.pass !== null) || typeof proposal.why !== "string"
      || typeof quality?.score !== "number" || !Number.isInteger(quality.score) || quality.score < 1 || quality.score > 5
      || typeof quality.why !== "string") throw new Error("judge returned an incomplete or invalid grade");
  return {
    intent: { pass: intent.pass, why: intent.why },
    coverage: { pass: coverage.pass, why: coverage.why },
    proposal: { pass: proposal.pass, why: proposal.why },
    quality: { pass: quality.score >= 4 && words <= 80, why: "judge " + quality.score + "/5, longest reply " + words + " words: " + quality.why },
  };
}

export async function assess(grades: Record<string, Grade>, words: number, judge: () => Promise<unknown>) {
  try {
    const judgment = await judge();
    Object.assign(grades, judgeGrades(judgment, words));
    const scored = Object.values(grades).filter((x) => x.pass !== null);
    return { status: "graded", score: scored.filter((x) => x.pass).length / scored.length, judge: judgment } as const;
  } catch (e) {
    return { status: "unavailable", score: null, why: "judge failed: " + (e instanceof Error ? e.message : String(e)) } as const;
  }
}

export function summarizeCases(cases: Assessment[]) {
  const counts = { graded: 0, unavailable: 0, skipped: 0, error: 0 };
  let total = 0;
  for (const { status, score } of cases) {
    counts[status]++;
    if (status === "graded" && score !== null) total += score;
  }
  return { selected: cases.length, ...counts, score: cases.length && cases.every((r) => r.status === "graded" && r.score !== null)
    ? Math.round(100 * total / cases.length) : null };
}
