import { RunContext, type Tool } from "@openai/agents";
import type OpenAI from "openai";
import { type NodeLink, Turn } from "../agent.ts";
import { type AccountRoute, type AppAction, appRead, settle } from "../apps.ts";
import { type Bulk, isBulk } from "../bulk.ts";
import type { Agent, Plan, Request, RequestMail, Usage } from "../core-contract.ts";
import { fields } from "../json-fields.ts";
import { failedReply, limitReply, MAX_OUTPUT_TOKENS, replyCents, transient } from "../keys.ts";
import { CALLS_GUIDE } from "../tools/calls.ts";
import { MEMORY_GUIDE } from "../tools/memory.ts";
import { WORK_GUIDE } from "../tools/work.ts";
import { UNTRUSTED_GUIDE } from "../untrusted.ts";
import type { Ask, Body, Done, Job, Reply, ToolCall } from "./agents.ts";
import { draftRedirect, may } from "./grants.ts";
import { REMY_AGENT } from "./work.ts";

/** What the home gives: its model client, its tools and its own actions. */
export interface Home {
  model: string;
  /** `waiting` hears when a call has to wait for a place, and when it gets one. */
  client(job: Job, waiting: (on: boolean) => void): Promise<OpenAI>;
  /** What Remy knows about him that fits this work. */
  memory(job: Job): Promise<string>;
  timeZone(): string;
  /** Whether this run may use Remy's phone. */
  calls(job: Job): boolean;
  /** What this run should know about how he asked, now. */
  note?(job: Job): string;
  /** How to write this plan. */
  planning(plan: Plan): string;
  /** The tools this agent may use now. `turn` is this one call's; `ask` stops it for his answer. */
  tools(job: Job, turn: Turn, ask: (ask: Ask) => never): Promise<Tool[]>;
  /** Runs an action he said yes to, checked again against what this agent may use. */
  act(job: Job, action: AppAction, signal: AbortSignal): ReturnType<Body["act"]>;
  /** The email conversation an action answers, the account it was read with and the messages `seen` in it. Undefined when it answers none. */
  answers(job: Job, action: AppAction, signal: AbortSignal): Promise<(Pick<RequestMail, "about" | "names"> & { account?: AccountRoute; seen: string[] }) | undefined>;
  wait(work: Promise<void>): void;
  wake(at: number): void;
  due(agent: Agent, at: number): void;
  schedules: boolean;
}

type FunctionTool = Extract<Tool, { type: "function" }>;
const NAMES: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", googledrive: "Google Drive", googletasks: "Google Tasks", github: "GitHub" };
const appName = (tool: string) => { const app = tool.split("_")[0].toLowerCase(); return NAMES[app] ?? app.charAt(0).toUpperCase() + app.slice(1); };
const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase().trim();
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
interface ToolArguments {
  action?: string;
  tool?: string;
  arguments?: AppAction["arguments"];
  work?: { title?: string } | { title?: string }[];
  change?: Record<string, unknown>;
  id?: string;
  kind?: string;
  task?: string;
  query?: string;
  title?: string;
  at?: string;
  service?: string;
  want?: string;
  who?: string;
}
const parsed = (args: string): ToolArguments => { try { return JSON.parse(args) ?? {}; } catch { return {}; } };

/** Reads and the brain's own lists: running one twice changes nothing. */
const REPEATABLE = new Set(["recall", "look", "shortlist", "draft_plan"]);

function actionTitle({ tool, arguments: args }: AppAction): string {
  const to = [args.recipient_email ?? args.to ?? []].flat().join(", ");
  const subject = args.subject ? `: ${args.subject}` : "";
  if (tool === "GMAIL_SEND_EMAIL") return `Send an email to ${to || "someone"}${subject}`;
  if (tool === "GMAIL_REPLY_TO_THREAD") return `Reply by email${to ? ` to ${to}` : ""}`;
  if (tool === "GMAIL_SEND_DRAFT") return "Send a draft email";
  if (/^GOOGLECALENDAR_CREATE_EVENT/.test(tool)) return `Add to Google Calendar: ${args.summary ?? "an event"}`;
  return `${appName(tool)}: ${words(tool.slice(tool.indexOf("_") + 1))}`;
}

const YES: [RegExp, string][] = [[/SEND|REPLY|FORWARD/, "Send"], [/DELETE|TRASH|REMOVE/, "Delete"], [/MERGE/, "Merge"], [/ARCHIVE/, "Archive"], [/CREATE|INSERT|ADD/, "Create"], [/UPDATE|PATCH|EDIT|MODIFY|MOVE/, "Change"]];
const actionTool = (action: AppAction) => String(isBulk(action) ? action.arguments.tool : action.tool);
/** The word on the yes button; "Approve" when none fits. */
const yes = (action: AppAction) => YES.find(([test]) => test.test(actionTool(action)))?.[1];

const LABELS: Record<string, string> = { recipient_email: "To", extra_recipients: "Also to", cc: "Cc", bcc: "Bcc", body: "Message", message_body: "Message", summary: "Title", start_datetime: "Starts", end_datetime: "Ends", attendees: "Guests" };
const labelOf = (key: string) => LABELS[key] ?? capital(words(key));
const blank = (value: unknown) => value === undefined || value === null || value === "";
/** All of what a yes does, each part in full. */
function details(action: AppAction): Request["details"] {
  if (isBulk(action)) {
    const { ids, args, groups, noun, tool } = action.arguments as unknown as Bulk;
    const how = (own?: object) => `${words(tool)} ${JSON.stringify({ ...args, ...own })}`;
    return [{ label: "What changes", value: `${ids?.length ?? 0} ${noun}` },
      ...(groups?.length ? groups.map((group, n) => ({ label: group.label || `Group ${n + 1}`, value: `${group.ids.length} ${noun}: ${how(group.args)}` })) : [{ label: "How", value: how() }])];
  }
  const given = action.arguments;
  /** The conversation a reply goes to and "me" tell him nothing the address doesn't. */
  const plain = (key: string) => (key === "thread_id" && Boolean(given.recipient_email)) || (key === "user_id" && given[key] === "me");
  return Object.entries(given).filter(([key, value]) => !blank(value) && !plain(key))
    .map(([key, value]) => ({ label: labelOf(key), value: typeof value === "string" ? value : JSON.stringify(value) }));
}

const MAILS = new Set(["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD"]);
/** The argument that is an email's words, when his card can let him change them: there is one, and it's what they'll read, not HTML. */
const wordsOf = ({ tool, arguments: args }: AppAction) => {
  if (!MAILS.has(tool) || (args.is_html !== undefined && args.is_html !== false)) return undefined;
  const [key, ...more] = Object.keys(args).filter((key) => labelOf(key) === "Message" && !blank(args[key]));
  return !more.length && key in LABELS && typeof args[key] === "string" ? key : undefined;
};

/** What one model reply took. */
export function usageOf(model: string, reply: OpenAI.Responses.Response): Usage {
  const { input_tokens: input, output_tokens: output, input_tokens_details } = reply.usage ?? {};
  const cached = input_tokens_details?.cached_tokens, cents = replyCents(model, reply);
  return { input: input ?? 0, output: output ?? 0, ...(cached != null && { cached }), ...((cents > 0 || (input != null && output != null)) && { cents }) };
}

function callTitle({ name, args }: ToolCall): string {
  const given = parsed(args);
  if (name === "apps") {
    if (given.action === "find") return `Looked for a way to ${String(given.task ?? "do that").slice(0, 120)}`;
    if (given.action === "connected") return "Checked his connected apps";
    if (given.action === "scan") return `Read all of ${appName(String(given.tool ?? "an app"))}: ${words(String(given.tool ?? "").split("_").slice(1).join("_"))}`;
    return given.tool ? actionTitle({ tool: String(given.tool), arguments: {} }) : "Used an app";
  }
  if (name === "gmail") return { search: given.query ? `Searched Gmail: ${String(given.query).slice(0, 120)}` : "Read the inbox", read: "Read an email", draft: "Prepared a Gmail draft", send: "Asked to send an email" }[String(given.action)] ?? "Used Gmail";
  if (name === "start_work") { const work = [given.work ?? []].flat(); return `Started ${work.length === 1 ? "a helper" : `${work.length} helpers`}: ${work.map((part) => part?.title).join(", ")}`; }
  if (name === "tell_work") return "Wrote to a helper";
  if (name === "stop_work") return "Stopped a helper";
  if (name === "ask_him") return "Asked him";
  if (name === "remind") return given.at === "none" ? "Took a reminder away" : `Set a reminder${given.title ? `: ${String(given.title).slice(0, 120)}` : ""}`;
  if (name === "draft_plan") return "Wrote the plan";
  if (name === "shortlist") return `Compared ${given.service === "doordash" ? "menus" : "products"}: ${String(given.want ?? "").slice(0, 120)}`;
  if (name === "call_for_him") return `Arranged a call to ${String(given.who ?? "someone").slice(0, 120)}`;
  if (name === "call_him") return "Arranged a call to him";
  if (name === "stop_calls") return "Stopped his calls";
  if (name === "look") return given.id ? `Read ${given.id.length < 20 ? given.id : `a ${given.kind}`}` : `Looked at his ${given.kind === "agent" ? "bots" : `${given.kind}s`}`;
  if (given.change?.op) {
    const [kind, verb] = String(given.change.op).split(".");
    const target = given.change[kind];
    const item = fields(target);
    const label = item.title ?? item.name;
    const suffix = label ? `: ${label}` : typeof target === "string" && target.length < 20 ? ` ${target}` : "";
    return `${capital(verb)} ${kind === "agent" ? "bot" : kind}${suffix}`;
  }
  return given.title ? `${capital(words(name))}: ${String(given.title).slice(0, 120)}` : capital(words(name));
}

/** Remy and the bots as `Agents` runs them: the Chat agent's model, tools and approvals, cut to what each may use. */
export function body(home: Home, billing: Body["billing"]): Body {
  const turnFor = (job: Job, signal?: AbortSignal) => {
    const node: NodeLink = { device: "cloud", tools: [], appOnly: true, screen: false, status: () => {}, call: async () => ({ ok: false, error: "There's no device here." }) };
    const abort = new AbortController();
    if (signal?.aborted) abort.abort(); else signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const turn = new Turn(node, job.text, abort);
    ({ scans: turn.scans, drafts: turn.drafts } = keptFor(job));
    return turn;
  };
  /**
   * What a run's calls share, until it ends or the Brain restarts. A scan's number is never given out twice, so one from
   * before a restart is read again instead of being taken for another.
   */
  const kept = new Map<string, { facts?: Promise<string>; scans: Turn["scans"]; drafts: Turn["drafts"] }>();
  const keptFor = ({ run }: Job) => {
    const mine = kept.get(run.id) ?? { scans: { before: Math.floor((Date.now() - run.created_at) / 1000), found: [] }, drafts: { count: 0 } };
    kept.set(run.id, mine);
    return mine;
  };
  const never = (): never => { throw new Error("needs consent"); };

  return {
    billing,
    async think(job, input, signal, waiting): Promise<Reply> {
      const { run, agent } = job;
      const facts = may(agent, "memory") ? await (keptFor(job).facts ??= home.memory(job).catch(() => "")) : "";
      const tools = (await home.tools(job, turnFor(job), never)).filter((tool): tool is FunctionTool => tool.type === "function");
      const response = await (await home.client(job, waiting)).responses.create({
        model: job.model ?? home.model, input: [input[0], ...(facts ? [{ role: "developer", content: facts }] : []), ...input.slice(1)] as OpenAI.Responses.ResponseInput, prompt_cache_key: run.id, store: false, max_output_tokens: MAX_OUTPUT_TOKENS, parallel_tool_calls: true,
        reasoning: { effort: job.effort ?? "low" }, include: ["reasoning.encrypted_content"],
        tools: [
          ...tools.map(({ name, description, parameters }) => ({ type: "function" as const, name, description, parameters: parameters as Record<string, unknown>, strict: false })),
          ...(may(agent, "web") ? [{ type: "web_search" as const, search_context_size: "low" as const, user_location: { type: "approximate" as const, timezone: home.timeZone() } }] : []),
        ],
      }, { signal });
      if (response.status === "failed") throw Object.assign(new Error("model failed"), { status: 500, code: response.error?.code });
      const { output } = response;
      const calls = output.flatMap((item) => (item.type === "function_call" ? [{ id: item.call_id, name: item.name, args: item.arguments }] : []));
      if (!output.length) throw Object.assign(new Error(`empty reply for ${run.id}`), { status: 500 });
      return {
        items: output, calls,
        text: output.flatMap((item) => (item.type === "message" ? item.content.map((part) => (part.type === "output_text" ? part.text : part.refusal)) : [])).join("\n").trim(),
        searches: output.flatMap((item) => (item.type === "web_search_call" && item.action?.type === "search" ? [item.action.query ?? "the web"] : [])),
        usage: usageOf(job.model ?? home.model, response),
      };
    },

    async use(job, call, signal): Promise<Done> {
      const turn = turnFor(job, signal);
      turn.callId = call.id;
      let asked: Ask | undefined;
      const tools = await home.tools(job, turn, (ask) => { asked = ask; return never(); });
      const tool = tools.find((tool): tool is FunctionTool => tool.type === "function" && tool.name === call.name);
      if (!tool) return { failed: true, text: `There's no tool called ${call.name}.` };
      // A delete may have come while the tools were looked up.
      signal.throwIfAborted();
      const said = await tool.invoke(new RunContext(), call.args).catch((error: unknown) => {
        if (asked || turn.consentAction) return "";
        throw error;
      });
      const action = turn.consentAction;
      const redirect = action && draftRedirect(actionTool(action));
      if (redirect) return { text: `Failed: ${redirect}`, failed: true };
      if (action && isBulk(action) && action.arguments.tool === "GMAIL_REPLY_TO_THREAD") return { text: "Failed: he has to see each reply. Ask for them one at a time.", failed: true };
      if (action) {
        asked = { title: isBulk(action) ? (turn.consent ?? "Change all of these?") : actionTitle(action), details: details(action), yes: yes(action), action };
        if (MAILS.has(action.tool)) {
          const { include_signature: _, ...args } = action.arguments;
          const words = wordsOf(action);
          const { account = action.account, seen, ...conversation } = (await home.answers(job, action, signal).catch(() => undefined)) ?? {};
          if (action.tool === "GMAIL_REPLY_TO_THREAD" && !account) return { text: "Failed: Gmail didn't say which mailbox that conversation is in, so he wasn't asked. Try again.", failed: true as const };
          // What goes is what he saw: from the mailbox his card names, and without the signature Gmail adds unless told not to.
          asked = { ...asked, details: details({ ...action, arguments: args }), mail: { ...(words ? { edit: LABELS[words] } : {}), ...conversation }, words,
            action: { ...action, arguments: { ...args, include_signature: false }, ...(account ? { account } : {}), ...(seen ? { seen } : {}) } };
        }
      }
      if (asked) return { text: "", ask: asked };
      const text = typeof said === "string" ? said : JSON.stringify(said);
      return { text: turn.uncertain ? `${text}\nIt may have gone through. Check before doing it again.` : text, ...(/^(Failed|Not done|Unconfirmed:)/.test(text) ? { failed: true as const } : {}) };
    },

    repeatable({ name, args }: ToolCall) {
      if (REPEATABLE.has(name)) return true;
      const { action, tool, arguments: given } = parsed(args);
      if (name === "gmail") return action === "search" || action === "read";
      return name === "apps" && (["find", "scan", "connected"].includes(action ?? "") || (action === "run" && appRead(String(tool), given ?? {})));
    },

    title: callTitle,

    act: async (job, action, signal) => {
      const redirect = draftRedirect(actionTool(action));
      if (redirect) return { ok: false, text: redirect };
      return settle(home.act(job, action, signal));
    },

    guide(job) {
      const { agent, run, readOnly } = job;
      const remy = agent.id === REMY_AGENT;
      return [
        remy ? "You are Remy, his personal assistant." : `You are ${agent.name}, one of his bots in Remy.`,
        "You work in the background and he reads what you write in this thread, so be brief and plain: the result first, then only what he must know. Say what you did, what you couldn't do and why. Never report something as done unless a tool's result shows it.",
        "Use only your tools. Call several at once when they don't depend on each other. Read before you change anything. When a tool stops for his yes, he sees the exact change; the answer reaches you later, so don't ask in words as well. If something important is unclear and you can't find it out, ask him with ask_him. Otherwise choose sensibly and say what you chose.",
        readOnly ? "This work is read only: don't change anything." : "", home.note?.(job) ?? "",
        UNTRUSTED_GUIDE, may(agent, "memory") ? `${MEMORY_GUIDE} Here forget takes only ids, and he says yes to it in Needs you, not in words.` : "", job.plan ? home.planning(job.plan) : may(agent, "agents") || may(agent, "code") ? WORK_GUIDE : "", !job.plan && home.calls(job) ? CALLS_GUIDE : "",
        agent.instructions ? `${remy ? "What he wants from you" : "Your instructions from him"}:\n${agent.instructions}` : "",
        `It was ${new Date(run.created_at).toLocaleString("en-US", { timeZone: home.timeZone(), dateStyle: "full", timeStyle: "short" })} (${home.timeZone()}) when this work started.`,
      ].filter(Boolean).join("\n\n");
    },

    failure(error) {
      return { reason: limitReply(error) ?? failedReply(error, false), again: transient(error) };
    },
    wait: home.wait,
    over: (run) => void kept.delete(run),
    wake: home.wake,
    due: home.due,
    schedules: home.schedules,
  };
}
