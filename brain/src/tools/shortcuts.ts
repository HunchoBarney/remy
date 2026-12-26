import type { Tool } from "@openai/agents";
import { type Direct, FINAL, object, jsonTool } from "./shared.ts";

/** Shortcuts the person already has in the Shortcuts app, run by name. */
export function shortcutTool(direct: Direct): Tool {
  return jsonTool({
    name: "shortcut",
    description: "Shortcuts the person already made in the Shortcuts app. Use it only when they ask for a shortcut by name (\"run Fan Light On\") or for something only one of their shortcuts does. action list names them all; action run runs one by its exact name, with optional text input, and returns its output. The Mac asks the person before every run.",
    parameters: object({
      action: { type: "string", enum: ["list", "run"] },
      name: { type: "string" },
      input: { type: "string", description: "Optional text passed to the shortcut as its input." },
      final: FINAL,
    }, ["action"]),
    strict: false,
    execute: ({ action, ...args }) => action === "list"
      ? direct("list_shortcuts", args, "Checking your shortcuts")
      : direct("run_shortcut", args, `Running ${args.name}`),
  });
}
