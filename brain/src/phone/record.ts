import type { Request, Run } from "../core-contract.ts";
import type { Core, Listener } from "../core/core.ts";
import { BRAIN_RUNNER, CALL_THREAD as THREAD, isActive, isCallThread, REMY_AGENT } from "../core/work.ts";
import { shown } from "./numbers.ts";
import type { Call, Line as Said } from "./store.ts";

/** What the record asks of the phone line. Each may be repeated, and one for a call that has moved on changes nothing. */
export interface RecordLine {
  /** Undefined when it's done, otherwise why not; `unsure` when the line never said. */
  answer(call: string, yes: boolean, action: string): Promise<{ why: string; unsure: boolean } | undefined>;
  reply(call: string, question: string, text: string): Promise<void>;
  stop(call: string): Promise<void>;
  /** Stops every call `run` asked for, those to him included, and keeps it from making more. */
  stopRun(run: string): Promise<void>;
  /** Has a call that hasn't dialed wait for his tap. `by`: the call, or the run that asked for it. */
  hold(by: string): Promise<void>;
  /** The calls that aren't over. */
  open(): Promise<Call[]>;
  /** A call as it is now, with what was said once it's written up. */
  look(call: string): Promise<{ call: Call; lines?: Said[] } | undefined>;
}

export { isCallThread };
export const callThread = (call: string) => THREAD + call;
const APPROVAL = "call_", QUESTION = "call_q_";
/** What the other side of a call asks is for him alone: they may still say no, and then nothing they said is kept. */
export const isCallQuestion = (request: string) => request.startsWith(QUESTION);
const FROM: Partial<Record<Said["who"], "me" | "agent" | "other">> = { them: "other", remy: "agent", you: "me" };

/**
 * Keeps each call Remy makes for him in the shared record: a thread with one run, his yes and what the other side asks
 * as requests, then what was said and a result. The run that asked for the call waits for it as for a helper, so the
 * result reaches his thread. The phone line stays in charge of the call; this follows it and passes back what he answers
 * or stops anywhere in the app.
 */
export class CallRecord implements Listener {
  /** `missed` hears of a call he said yes to that wasn't made, or that may have been (`unsure`). */
  constructor(private readonly core: Core, private readonly line: RecordLine, private readonly missed: (call: string, who: string, unsure: boolean) => void, private readonly wait: (work: Promise<unknown>) => void) {
    core.listeners.add(this);
  }

  /** The run of a call. Others in its thread are Remy going on with it afterwards. */
  private run(thread: string): Run | undefined {
    return isCallThread(thread) ? this.core.store.all("run", { thread }).at(-1) : undefined;
  }

  /** The call moved on. `lines` comes once it's over and written up. */
  moved(call: Call, lines?: Said[], existingOnly = false): boolean {
    if (call.kind === "you") return false;
    const { core } = this;
    const { store } = core;
    const thread = callThread(call.id);
    const over = call.state === "cancelled" || lines !== undefined;
    if (!store.get("thread", thread) ? existingOnly || call.state === "cancelled" : !this.run(thread) || !isActive(this.run(thread)!)) return false;
    core.change((work) => {
      if (!store.get("thread", thread)) {
        const title = `Call ${call.who}`;
        const asking = call.run ? store.get("run", call.run) : undefined;
        const above = asking && isActive(asking) && !asking.stopping ? asking : undefined;
        work.createThread({ id: thread, title, parent: above?.thread });
        const { id } = work.startRun(thread, { title, text: call.purpose, parent: above?.id, callRecord: true });
        const run = work.moveRun(id, "running")!;
        work.say(thread, `Call ${call.who} at ${shown(call.number)}, to ${call.purpose}.`, "agent", run);
      }
      const run = this.run(thread)!;
      const step = (state: "started" | "done" | "failed") => store.append(thread, { type: "step", step: "call", title: `Calling ${call.who}`, state, tool: "phone", ...(call.seconds ? { ms: call.seconds * 1000 } : {}) }, run.id);
      const began = store.events(thread, { limit: 200 }).events.some(({ body }) => body.type === "step" && body.step === "call");
      const approval = `${APPROVAL}${call.id}_${call.action}`;
      const asked = store.get("request", approval);
      if (call.state === "asking" && !asked && !run.stopping) {
        const agreed = call.consent === "needed";
        work.ask({
          id: approval, kind: "approval", title: `Call ${call.who}?`, run: run.id, yes: agreed ? "They agreed, call" : "Call", expires_at: call.at + 10 * 60_000,
          details: [{ label: "Number", value: shown(call.number) }, { label: "Remy will say", value: `I'm calling to ${call.purpose}` }, ...(call.find_out ? [{ label: "To find out", value: call.find_out }] : []), ...(call.may_share ? [{ label: "May tell them", value: call.may_share }] : []),
            ...(call.source_url ? [{ label: "Found at", value: call.source_url }] : []),
            ...(call.warning ? [{ label: "Check first", value: call.warning }] : []), ...(agreed ? [{ label: "You confirm", value: `${call.who} agreed to calls from your AI assistant.` }] : [])],
        });
      }
      if (asked?.state === "open" && (call.state === "dialing" || call.state === "live")) work.answer(approval, { yes: true });
      if (!over) for (const { id, text, answer, expires_at } of call.questions ?? []) {
        const known = store.get("request", QUESTION + id);
        if (!known && answer === undefined && expires_at > store.now && !run.stopping) work.ask({ id: QUESTION + id, kind: "question", title: `${call.who} has a question`, run: run.id, questions: [{ id, text, open: true }], expires_at });
        else if (known?.state === "open" && answer !== undefined) work.answer(known.id, { answers: { [id]: [answer] } });
      }
      if ((call.state === "dialing" || call.state === "live") && !began) step("started");
      if (!over) return;
      if (call.state === "cancelled") return void work.moveRun(run.id, "stopped", { reason: call.summary ?? "Remy didn't call." });
      for (const { who, text } of lines!) if (FROM[who]) work.say(thread, text, FROM[who]!, run, who === "them" ? call.who : undefined);
      const failed = call.state === "failed" || call.outcome === "dropped";
      if (began) step(failed ? "failed" : "done");
      const result = store.add("result", { id: `res_call_${call.id}`, kind: "call", title: `Call to ${call.who}`, summary: [call.summary, ...(call.follow_ups ?? []).map((item) => `• ${item}`)].filter(Boolean).join("\n"), run: run.id, thread });
      store.append(thread, { type: "result", result: result.id }, run.id);
      if (call.summary) work.say(thread, result.summary!, "agent", run);
      // The run that asked reads the reason as Remy's own words, so nothing from the call may be in it.
      const reason = run.stopping ? "Stopped during the call." : call.state === "failed" ? "The call didn't go through." : failed ? "The call was cut off." : undefined;
      work.moveRun(run.id, run.stopping ? "stopped" : failed ? "failed" : "done", { reason });
      // They said no, so nothing they said is kept.
      if (call.outcome === "declined") for (const request of store.all("request", { thread })) if (isCallQuestion(request.id)) {
        store.set("request", request, { questions: request.questions!.map((question) => ({ ...question, text: "Deleted, because they didn't want this call." })), answers: undefined });
      }
    });
    return true;
  }

  /** The line made this call for a run here. Its thread is made now, so Stop and the result reach it even if the line's own word never comes. */
  made(call: Call): void {
    if (!this.core.store.get("thread", THREAD + call.id)) this.moved(call);
  }

  /** He deleted the call, so its thread goes. False while Remy still works in it. */
  gone(call: string): boolean {
    const thread = callThread(call);
    if (!this.core.store.get("thread", thread)) return true;
    return this.core.change((work) => {
      const run = this.run(thread);
      if (run && isActive(run)) work.moveRun(run.id, "stopped");
      if (work.activeRuns(thread).length) return false;
      work.deleteThread(thread);
      return true;
    }).value;
  }

  settled(request: Request): void {
    const { thread = "", id, state } = request;
    if (!isCallThread(thread)) return;
    const call = thread.slice(THREAD.length);
    if (isCallQuestion(id)) {
      const question = id.slice(QUESTION.length), text = request.answers?.[question]?.join(", ");
      if (state === "answered" && text) this.wait(this.line.reply(call, question, text));
    } else if (id.startsWith(`${APPROVAL}${call}_`) && (state === "approved" || state === "declined")) {
      this.wait(this.line.answer(call, state === "approved", id.slice(APPROVAL.length + call.length + 1)).then(async (refused) => {
        if (refused === undefined) return;
        if (state === "approved") this.missed(call, this.who(thread), refused.unsure);
        await this.line.stop(call);
        this.end(thread, "failed", refused.why);
      }));
    }
  }

  stopping(run: Run): void {
    if (this.run(run.thread)?.id === run.id) this.wait(this.stop(run.thread));
    else if (run.agent === REMY_AGENT && run.runner === BRAIN_RUNNER) this.wait(this.line.stopRun(run.id));
  }

  /** What he writes while a call waits to dial may be "wait", so it waits for his tap. */
  added(run: Run): void {
    const call = this.run(run.thread)?.id === run.id ? run.thread.slice(THREAD.length) : undefined;
    if (call ?? run.agent === REMY_AGENT) this.wait(this.line.hold(call ?? run.id));
  }

  private async stop(thread: string): Promise<void> {
    const call = thread.slice(THREAD.length);
    await this.line.stop(call);
    if (!(await this.line.look(call))) this.lose(thread, "stopped");
  }

  private who(thread: string): string {
    return (this.run(thread)?.title ?? "").replace(/^Call /, "");
  }

  /** The line doesn't know this call any more. One he hadn't said yes to was never made. */
  private lose(thread: string, state: "failed" | "stopped", reason?: string): void {
    const call = thread.slice(THREAD.length), run = this.run(thread);
    const asked = this.core.store.all("request", { thread }).filter(({ id }) => id.startsWith(`${APPROVAL}${call}_`));
    if (run && isActive(run) && (!asked.length || asked.some((request) => request.state === "approved"))) this.missed(call, this.who(thread), true);
    this.end(thread, state, reason);
  }

  private end(thread: string, state: "failed" | "stopped", reason?: string): void {
    const run = this.run(thread);
    if (run && isActive(run)) this.core.change((work) => work.moveRun(run.id, state, { reason }));
  }

  /** After a restart: what changed on the line, or was answered here, while nobody was listening. */
  async catchUp(called: (call: Call) => void): Promise<void> {
    const { store } = this.core;
    const runs = this.core.work.activeRuns();
    for (const run of runs) if (run.stopping && this.run(run.thread)?.id !== run.id) this.stopping(run);
    for (const call of await this.line.open()) {
      this.made(call);
      const wrote = (run?: Run) => run && store.events(run.thread, { run: run.id, limit: 200 }).events.some(({ at, body }) => at >= call.at && body.type === "message" && body.from === "me");
      if (call.state === "starting" && (wrote(call.run ? store.get("run", call.run) : undefined) || wrote(this.run(THREAD + call.id)))) await this.line.hold(call.id);
    }
    for (const run of runs) {
      const still = store.get("run", run.id);
      if (!still || !isActive(still) || this.run(run.thread)?.id !== run.id) continue;
      if (run.stopping) await this.stop(run.thread);
      const now = await this.line.look(run.thread.slice(THREAD.length));
      if (!now) {
        this.lose(run.thread, "failed", "Remy lost track of this call.");
        continue;
      }
      if (this.moved(now.call, now.lines, true) && now.lines) called(now.call);
      for (const request of store.all("request", { thread: run.thread })) if (request.state !== "open") this.settled(request);
    }
  }
}
