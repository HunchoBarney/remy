import { DEFAULT_MODEL_BY_PROVIDER, ProviderDriverKind, ProviderInstanceId, type ModelSelection, type ServerProviderModel } from "@t3tools/contracts";
import { fail, type TurnMode } from "../protocol.ts";

export const CODEX = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const EFFORT = "reasoningEffort";

type Model = Pick<ServerProviderModel, "slug" | "name" | "capabilities">;

const effortsOf = (model: Model | undefined): { efforts: string[]; defaultEffort?: string } => {
  const option = model?.capabilities?.optionDescriptors?.find(({ id }) => id === EFFORT);
  if (option?.type !== "select") return { efforts: [] };
  const usual = option.options.find(({ isDefault }) => isDefault)?.id;
  return { efforts: option.options.map(({ id }) => id), ...(usual === undefined ? {} : { defaultEffort: usual }) };
};

export const listModels = (models: readonly Model[]): Record<string, unknown> => ({
  models: models.map((model) => ({ id: model.slug, name: model.name, ...effortsOf(model) })),
  ...(models[0] ? { defaultModel: models[0].slug } : {}),
});

export interface ModelChoice {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

/**
 * The model a turn runs on. One the person asks for now must exist; what the task used before gives
 * way to the default once it is gone. ChatGPT can fail to answer with the list, and then his choice
 * goes to Codex as it is.
 */
export const selectModel = (models: readonly Model[], mode: TurnMode, asked: ModelChoice, saved: ModelChoice = {}): ModelSelection => {
  const wanted = asked.model ?? saved.model;
  const found = models.find(({ slug }) => slug === wanted);
  if (asked.model !== undefined && models.length > 0 && !found) {
    fail("invalid", "That model isn't available.", { reason: "unknownModel", detail: "That model isn't available with this ChatGPT account." });
  }
  const chosen = found ?? models[0];
  const model = chosen?.slug ?? wanted ?? DEFAULT_MODEL_BY_PROVIDER[CODEX_DRIVER] ?? "gpt-5";
  const offered = (effort: string) => models.length === 0 || effortsOf(chosen).efforts.includes(effort);
  if (asked.effort !== undefined && !offered(asked.effort)) {
    fail("invalid", "That model has no such effort.", { reason: "unknownEffort", detail: "That model doesn't offer this effort." });
  }
  const kept = model === saved.model && saved.effort !== undefined && offered(saved.effort) ? saved.effort : undefined;
  const effort = asked.effort ?? kept;
  return { instanceId: CODEX, model, options: [{ id: "remySandbox", value: mode }, ...(effort === undefined ? [] : [{ id: EFFORT, value: effort }])] };
};

export const effortOf = ({ options }: ModelSelection): string | undefined => {
  const value = options?.find(({ id }) => id === EFFORT)?.value;
  return typeof value === "string" ? value : undefined;
};
