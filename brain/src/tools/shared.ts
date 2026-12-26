import { tool, type Tool, type ToolOutputImage, type ToolOutputText } from "@openai/agents";
import type { AppAction } from "../apps.ts";

export type { ForgetTarget, NodeLink, NodeResult, Turn } from "../agent.ts";

export const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object" as const, properties, required, additionalProperties: false as const });

export interface JsonToolSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export const jsonTool = tool as <Args extends object = Record<string, unknown>>(options: {
  name: string;
  description: string;
  parameters: JsonToolSchema;
  strict: boolean;
  execute: (args: Args) => unknown;
}) => Tool;

export const screenshot = (text: string, image: string): [ToolOutputText, ToolOutputImage] =>
  [{ type: "text", text }, { type: "image", image: "data:image/png;base64," + image, detail: "auto" }];

/** A step on the Mac that the person's one yes runs exactly as he heard it, so nothing can change between the question and the yes. */
export const REMY_MAC = "REMY_MAC";
export const macAction = (tool: string, args: Record<string, unknown>, step: string, final = false): AppAction =>
  ({ tool: REMY_MAC, arguments: { tool, args, step, ...(final ? { final } : {}) } });

/** Marks a direct tool call as the whole request, so its report is the answer. */
export const FINAL = { type: "boolean", description: "True if this completes the request. The successful tool report becomes the reply." };

/** Runs one direct tool on the node and returns its report; with final: true the report is the answer. */
export type Direct = (name: string, args: Record<string, unknown>, step: string, draftForSend?: boolean) => Promise<string>;
