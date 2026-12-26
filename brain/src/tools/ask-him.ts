import type { Tool } from "@openai/agents";
import { object, jsonTool } from "./shared.ts";
import type { Ask } from "../core/agents.ts";

/** A question that waits for him in Needs you, answered from any device. */
export function askHimTool(ask: (ask: Ask) => never): Tool {
  return jsonTool({
    name: "ask_him",
    description: "Ask him one or more questions you can't settle yourself. The answer reaches you later. Put everything you need into one call. Give options when the likely answers are few.",
    parameters: object({
      questions: { type: "array", minItems: 1, maxItems: 5, items: object({
        text: { type: "string" },
        options: { type: "array", items: { type: "string" }, maxItems: 8, description: "Short choices. He can always write his own answer." },
        several: { type: "boolean", description: "True when he may pick more than one." },
      }, ["text"]) },
    }, ["questions"]),
    strict: false,
    execute: (args: { questions: { text: string; options?: string[]; several?: boolean }[] }) => {
      const asked = (Array.isArray(args.questions) ? args.questions : []).slice(0, 5).flatMap((question, n) => {
        const text = String(question?.text ?? "").trim().slice(0, 500);
        const options = Array.isArray(question?.options) ? [...new Set(question.options.map((option) => String(option).trim().slice(0, 200)).filter(Boolean))].slice(0, 8) : [];
        return text ? [{ id: `q${n + 1}`, text, ...(options.length ? { options, open: true as const, ...(question.several === true ? { several: true as const } : {}) } : {}) }] : [];
      });
      if (!asked.length) return "Ask at least one question.";
      return ask({ title: asked[0].text, details: [], questions: asked });
    },
  });
}
