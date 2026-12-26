import type { Issue, Run } from "../core-contract.ts";
import { untrusted } from "../untrusted.ts";
import { firstLine } from "./line.ts";
import { type CoreStore, MAX_PAGE } from "./store.ts";

/** The most of an issue's comments a run starts with, newest kept. */
const MAX_COMMENTS = 100_000;

/** Who a message is from, for an agent. A name is whatever its sender or another app gave, so it never stands alone or starts a line: one could be "He". */
export const speaker = ({ from, name }: { from: "me" | "agent" | "other"; name?: string }) =>
  from === "me" ? "He" : `${from === "agent" ? "Agent" : "Someone else"}${name ? ` (${name.replace(/\s+/g, " ")})` : ""}`;

/** An address or id another app may have given. Anything that could read as more than one word is marked as data. */
const word = (text: string, app: string) => (/^[^\s\u0085<>\uff1c\ufe64\u2329\u3008\u27e8\u2039]+$/.test(text) ? text : untrusted(app, text));
/** A link in words an agent can use. Threads and runs are ids of Remy's own, which say nothing to it. */
const linked = (link: Issue["links"][number], app: string) => {
  if ("id" in link) return "";
  const title = link.title ? `\n${untrusted(app, link.title)}` : "";
  if (link.kind === "mail") return `An email conversation is linked: thread_id "${word(link.thread, app)}", account "${word(link.account, app)}".${title}`;
  return `Linked ${link.kind === "url" ? "page" : `pull request${link.state ? ` (${link.state})` : ""}`}: ${word(link.url, app)}${title}`;
};

/** What whoever works on `issue` needs to know. His own words are said to be his; anyone else's are data. */
export function issueBrief(store: CoreStore, issue: Issue): string {
  const app = issue.source?.app ?? "an agent";
  const parts = [["title", issue.title], ["description", store.body(issue.id).trim()]].filter(([, text]) => text);
  const [mine, theirs] = [false, true].map((other) => parts.filter(([part]) => Boolean(issue.others?.includes(part === "title" ? "title" : "body")) === other));
  const comments: string[] = [];
  let size = 0;
  let before: number | undefined;
  read: do {
    const page = store.events(issue.id, { limit: MAX_PAGE, before });
    before = page.more ? page.events[0].seq : undefined;
    for (const { body } of page.events.reverse()) {
      if (body.type !== "message") continue;
      const comment = body.from === "me" ? `He commented:\n${body.text}` : untrusted(app, `${speaker(body)} commented:\n${body.text}`);
      if ((size += comment.length) > MAX_COMMENTS) { comments.unshift("Earlier comments are left out."); break read; }
      comments.unshift(comment);
    }
  } while (before !== undefined);
  return [
    `This work is for issue ${issue.id}:`,
    theirs.length ? untrusted(app, theirs.map(([, text]) => text).join("\n")) : "",
    mine.length ? `${mine.map(([, text]) => text).join("\n")}\n(He wrote the ${mine.map(([part]) => part).join(" and ")} above.)` : "",
    issue.source?.url ? word(issue.source.url, app) : "",
    ...comments,
    ...issue.links.map((link) => linked(link, app)),
  ].filter(Boolean).join("\n");
}

/** One line of what came out of a run: the start of its runner's summary, or else of the last thing its agent said. */
export function issueOutcome(store: CoreStore, run: Run, summary?: string): string | undefined {
  const { events } = store.events(run.thread, { run: run.id, limit: MAX_PAGE });
  const said = events.flatMap(({ body }) => (body.type === "message" && body.from === "agent" ? [body.text] : []));
  const made = events.flatMap(({ body }) => (body.type === "result" ? [body.result] : [])).at(-1);
  const result = made ? store.get("result", made) : undefined;
  return firstLine(summary ?? said.at(-1) ?? result?.summary ?? result?.title ?? "", 160) || undefined;
}
