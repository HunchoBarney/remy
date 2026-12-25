import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Engine } from "../src/engine.ts";
import { run } from "../src/proc.ts";

export type Step =
  | { write: string; text: string; times?: number }
  | { sh: string }
  /** A command that prints this without a real one. An unfinished one goes on until the run ends. */
  | { print: string[]; times?: number; unfinished?: true }
  /** A value the engine knows is secret. */
  | { hide: string }
  | { wait: number }
  | { text: string }
  | { ask: string }
  /** Waits for a message from the person and writes it to this file. */
  | { hear: string }
  /** Writes every message from the person that came so far, or comes within half a second. */
  | { heard: string }
  | { fail: string }
  /** On the first attempt, saves a session and waits for the runner to be killed. Later ones write what was saved. */
  | { crash: string };

/** Stands in for a model: the prompt is the list of steps to take. */
export const scripted: Engine = {
  async run({ spec, cwd, env, signal, session, again, said, saveSession, emit, began, hide, ask, onSay }) {
    for (const step of JSON.parse(spec.prompt) as Step[]) {
      signal.throwIfAborted();
      if ("write" in step) {
        mkdirSync(dirname(join(cwd, step.write)), { recursive: true });
        writeFileSync(join(cwd, step.write), step.text.repeat(step.times ?? 1));
        emit("step", { title: `Edited ${step.write}` });
      } else if ("sh" in step) {
        const command = began(step.sh);
        const { code, ms } = await run(step.sh, { cwd, env, signal, heard: command.printed });
        command.ended({ code, ms });
        if (code !== 0) throw new Error(`A command failed (exit ${code}).`);
      } else if ("print" in step) {
        for (let i = 0; i < (step.times ?? 1); i++) {
          const command = began(`print ${i}`);
          for (const text of step.print) command.printed(text);
          if (!step.unfinished) command.ended({ code: 0, ms: 1 });
        }
      } else if ("hide" in step) hide(step.hide);
      else if ("wait" in step) await sleep(step.wait, undefined, { signal });
      else if ("text" in step) emit("text", { text: step.text });
      else if ("ask" in step) emit("text", { text: (await ask({ title: step.ask })) ? "Allowed" : "Refused" });
      else if ("hear" in step) {
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        onSay(resolve);
        if (said.length) resolve(said.shift()!);
        writeFileSync(join(cwd, step.hear), await promise);
      } else if ("heard" in step) {
        const all = [...said];
        onSay((text) => void text.then((words) => all.push(words)));
        await sleep(500, undefined, { signal });
        writeFileSync(join(cwd, step.heard), JSON.stringify(all));
      } else if ("fail" in step) throw new Error(step.fail);
      else if (again) writeFileSync(join(cwd, step.crash), session!);
      else {
        saveSession(`session of ${spec.runId}`);
        emit("step", { title: "Saved a session" });
        await sleep(600_000, undefined, { signal });
      }
    }
    return { summary: "Did every step" };
  },
};
