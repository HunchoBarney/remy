import type { Tool } from "@openai/agents";
import { z } from "zod";
import { object, jsonTool } from "./shared.ts";
import type { Plan, PlanDraftPiece, Run } from "../core-contract.ts";
import { planPiece } from "../core/commands.ts";
import type { Core } from "../core/core.ts";
import { may } from "../core/grants.ts";
import { untrusted } from "../untrusted.ts";
import { sized } from "../core/files.ts";
import { inOrder, MAX_PIECES } from "../core/plans.ts";
import { CoreError } from "../core/store.ts";
import { BRAIN_RUNNER, REMY_AGENT } from "../core/work.ts";
import { coder } from "./work.ts";

/** What Remy hears instead of how to hand out work, when it writes a plan. */
export function planGuide({ store, work }: Core, plan: Plan): string {
  const { name, repos } = store.need("project", plan.project);
  const bots = store.all("agent").filter(({ kind, deleted, paused }) => kind === "bot" && !deleted && !paused);
  const files = work.files.sentTo(plan.id);
  const computers = store.all("runner").filter(({ id, engines }) => id !== BRAIN_RUNNER && engines.length);
  return [
    `You write a plan here for the project ${name}${repos.length ? ` (${repos.map(({ repo }) => repo).join(", ")})` : ""}, and do none of the work. He reads it, changes it and starts it himself. You can't start or change anything.`,
    `Give the plan with draft_plan: the fewest pieces that make sense, often 2 to 5 and never more than ${MAX_PIECES}. Each goes to one agent that sees only its own text, so write everything it needs there: the goal, what you know, limits and what to end with. Let pieces run at the same time unless one truly needs what another makes, and say so with after. A piece that waits gets what the earlier ones said. Chain dependent coding pieces on the same computer, each directly after one coding piece: each needs its predecessor's clean local commit. Remy won't combine separate revisions, copy uncommitted changes or publish for the handoff.`,
    computers.length ? `Work on a repository needs code: true. Computers: ${computers.map(({ name, parallel, online }) => `${name} (${parallel} at once${online ? "" : ", offline now"})`).join(", ")}.` : "None of his computers is set up for code, so leave code out.",
    bots.length ? `His bots, by name:\n${bots.map((bot) => `- ${bot.name}${may(bot, "code") ? " (can write code)" : ""}: ${bot.instructions.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")}\nUse one only where it fits. Otherwise leave agent off, and Remy does it.` : "He has no bots, so leave agent off.",
    files.length ? `He sent ${files.length === 1 ? "a file" : "files"} with the goal. An agent gets one only if you give it to its piece, by number${plan.pieces.length ? ". Leave out those he took from a piece" : ", and one you give to nobody goes to every piece"}. Only an agent with code: true can open files that aren't pictures or short text.\n${untrusted("file names", files.map(({ name, type, size }, n) => `${n + 1}. ${name} (${type}, ${sized(size)})`).join("\n"))}` : "",
    plan.pieces.length ? `The plan as it is now, with his own changes in it. Give all of it again with what he asks for changed, and keep the rest word for word.\n${untrusted("the plan", JSON.stringify(inOrder(plan.pieces).map(({ title, text, agent, runner, after, files: its = [] }, _, placed) => ({
      title, text, after: after.map((id) => placed.findIndex((piece) => piece.id === id) + 1),
      ...(its.length && { files: its.map((id) => files.findIndex((file) => file.id === id) + 1).filter(Boolean) }),
      ...(agent !== REMY_AGENT && { agent: store.get("agent", agent)?.name }), ...(runner !== BRAIN_RUNNER && { code: true, computer: store.get("runner", runner)?.name }),
    }))))}` : "",
    "Look things up first only when the plan depends on it. After draft_plan, end with one short sentence: what you assumed, or nothing he must know.",
  ].filter(Boolean).join("\n\n");
}

/** The one thing a run that writes a plan can do: hand him the draft. */
export function draftTool(core: Core, plan: Plan, run: Run): Tool {
  const { store } = core;
  const string = (description: string) => ({ type: "string", description });
  return jsonTool({
    name: "draft_plan", description: "Give him the plan to change and start. This starts nothing. Again, it replaces the last draft.", strict: false,
    parameters: object({
      pieces: { type: "array", minItems: 1, maxItems: MAX_PIECES, items: object({
        title: string("A few words he will recognise."), text: string("Everything its agent needs to know and do."),
        after: { type: "array", items: { type: "integer" }, description: "The numbers of earlier pieces it must wait for, from 1. Leave it off when it can start right away." },
        files: { type: "array", items: { type: "integer" }, description: "The numbers of his files that it needs, from 1. Leave it off when he sent none or it needs none." },
        agent: string("A bot's name. Leave it off for Remy."), code: { type: "boolean", description: "Work on the repository, on his computer." }, computer: string("Only when he named the computer for it."),
      }, ["title", "text"]) },
    }, ["pieces"]),
    execute: async (args: { pieces: Record<string, unknown>[] }) => {
      try {
        const given = Array.isArray(args?.pieces) ? args.pieces : [];
        const files = core.work.files.sentTo(plan.id);
        const wants = given.map((piece) => new Set([piece?.files ?? []].flat().map(Number)));
        if (wants.some((its) => [...its].some((n) => !files[n - 1]))) throw new CoreError("invalid", files.length ? `He sent ${files.length} files. Give them by number, from 1.` : "He sent no files.");
        // Later he has had his say about who gets what.
        const first = !store.need("plan", plan.id).pieces.length;
        const meant = (n: number) => files.flatMap(({ id }, at) => (wants[n].has(at + 1) || (first && !wants.some((its) => its.has(at + 1))) ? [id] : []));
        const pieces = given.map((piece, n): PlanDraftPiece => {
          const wanted = String(piece?.agent ?? "").trim().toLowerCase();
          const agent = wanted ? store.all("agent").find((agent) => !agent.deleted && agent.name.toLowerCase() === wanted) : store.need("agent", REMY_AGENT);
          if (!agent) throw new CoreError("not_found", `There's no bot called ${piece.agent}.`);
          const its = meant(n);
          const after = [piece?.after ?? []].flat().map(Number);
          if (after.some((before) => !(Number.isInteger(before) && before >= 1 && before <= n))) throw new CoreError("invalid", `Piece ${n + 1} can only wait for earlier pieces, by number.`);
          return { id: `p${n + 1}`, title: String(piece?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120), text: String(piece?.text ?? ""), agent: agent.id,
            runner: piece?.code === true || piece?.computer ? coder(store, piece.computer, plan.project).id : BRAIN_RUNNER, after: [...new Set(after)].map((before) => `p${before}`), ...(its.length ? { files: its } : {}) };
        });
        const parsed = z.array(planPiece).min(1).max(MAX_PIECES).safeParse(pieces);
        if (!parsed.success) return `Not done: ${z.prettifyError(parsed.error).slice(0, 600)}`;
        core.change((work) => { work.going(run.id); work.plans.drafted(plan.id, parsed.data); });
        return "He has the plan.";
      } catch (error) {
        if (!(error instanceof CoreError)) throw error;
        return `Not done: ${error.message}`;
      }
    },
  });
}
