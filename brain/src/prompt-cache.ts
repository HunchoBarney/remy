export interface PromptCacheEnv {
  PROMPT_CACHE_DIAGNOSTICS?: string;
  PROMPT_CACHE_GUIDE_AB?: string;
  PROMPT_CACHE_GUIDE_EVAL_INSTALL?: string;
}

export type CacheFamily = "agent" | "judge" | "simple" | "mail" | "mail-research";
type Arm = "control" | "guide_30m";
interface Baseline { id: string; at: number }

export const GUIDE_AB_MODEL = "gpt-6.2-sol";
const MAX_AGE_MS = 55 * 60_000;
const MAX_BASELINES = 192;
const RESPONSE_ID = /^resp_[a-zA-Z0-9_-]{1,123}$/;
const INSTALL_ID = /^[a-f0-9]{64}$/;

export interface CacheCall {
  family: CacheFamily;
  arm?: Arm;
  prior(now: number): Baseline | undefined;
  remember(reply: { id?: unknown; status?: unknown }, now: number): void;
  forget(baseline: Baseline): void;
}

export class PromptCache {
  private readonly baselines = new Map<string, Baseline>();

  constructor(private readonly env: PromptCacheEnv) {}

  for(install: string | undefined, family: CacheFamily): CacheCall | undefined {
    if (!install || !INSTALL_ID.test(install)) return;
    const diagnostics = this.env.PROMPT_CACHE_DIAGNOSTICS === "on";
    const setting = this.env.PROMPT_CACHE_GUIDE_AB;
    const arm = install === this.env.PROMPT_CACHE_GUIDE_EVAL_INSTALL && (setting === "control" || setting === "guide_30m") ? setting : undefined;
    if (!diagnostics && !arm) return;
    const key = `${install}:${family}:${arm ?? ""}`;
    return {
      family, ...(arm ? { arm } : {}),
      prior: (now) => {
        const baseline = diagnostics ? this.baselines.get(key) : undefined;
        if (baseline && now - baseline.at < MAX_AGE_MS) return baseline;
        if (baseline) this.baselines.delete(key);
      },
      remember: ({ id, status }, now) => {
        if (!diagnostics || status !== "completed" || typeof id !== "string" || !RESPONSE_ID.test(id)) return;
        this.baselines.delete(key);
        this.baselines.set(key, { id, at: now });
        if (this.baselines.size > MAX_BASELINES) this.baselines.delete(this.baselines.keys().next().value!);
      },
      forget: (baseline) => { if (this.baselines.get(key) === baseline) this.baselines.delete(key); },
    };
  }
}

export function markGuide(body: Record<string, unknown>, arm: Arm): boolean {
  const guide = Array.isArray(body.input) ? body.input[0] : undefined;
  if (guide?.role !== "developer") return false;
  const block = typeof guide.content === "string" ? { type: "input_text", text: guide.content }
    : Array.isArray(guide.content) && guide.content.length === 1 ? guide.content[0] : undefined;
  if (block?.type !== "input_text" || typeof block.text !== "string" || !block.text) return false;
  body.prompt_cache_key = `remy-guide-ab-v1:${arm}`;
  body.prompt_cache_options = { ...cacheOptions(body), mode: "implicit", ttl: "30m" };
  guide.content = [arm === "guide_30m" ? { ...block, prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" } } : block];
  return true;
}

export function cacheOptions(body: Record<string, unknown>): Record<string, unknown> {
  const options = body.prompt_cache_options;
  return options && typeof options === "object" && !Array.isArray(options) ? options as Record<string, unknown> : {};
}

const DIAGNOSES = new Set(["cache_hit", "cache_miss", "comparison_response_not_found", "unavailable"]);
const REASONS = new Set(["model_changed", "service_tier_changed", "tools_changed", "text_format_changed", "reasoning_effort_changed",
  "verbosity_changed", "prompt_cache_key_changed", "input_changed"]);

export function cacheDiagnosis(value: unknown): { diagnosis?: string; reason?: string; missed_tokens?: number; reusable_tokens?: number } {
  if (!value || typeof value !== "object") return {};
  const { type, reason, cache_missed_tokens, comparison_reusable_tokens } = value as Record<string, unknown>;
  if (typeof type !== "string" || !DIAGNOSES.has(type)) return { diagnosis: "unknown" };
  if (type !== "cache_miss") return { diagnosis: type };
  return {
    diagnosis: type, reason: typeof reason === "string" && REASONS.has(reason) ? reason : "unknown",
    ...(typeof cache_missed_tokens === "number" && Number.isSafeInteger(cache_missed_tokens) && cache_missed_tokens >= 0 ? { missed_tokens: cache_missed_tokens } : {}),
    ...(typeof comparison_reusable_tokens === "number" && Number.isSafeInteger(comparison_reusable_tokens) && comparison_reusable_tokens >= 0 ? { reusable_tokens: comparison_reusable_tokens } : {}),
  };
}
