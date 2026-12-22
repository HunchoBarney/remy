import type { Kept } from "./feed.ts";
import { ASK } from "./mail-kind.ts";
import type { Sql } from "./memory.ts";
import type { RecentMail } from "./recent-mail.ts";

const KEEP = 2_000;

/** A sender his answers settled, in the mailbox (`app:key`) he gave them in. */
export interface TaughtSender { box: string; connection_key?: string; app: string; id: string; name: string; needs: boolean }

const boxOf = (id: string) => id.split(":", 2).join(":");

/**
 * What he said about his mail: this email needs him, or it doesn't. That settles the email. When his last two answers about
 * a sender agree, they settle that sender's other mail in the same mailbox too, until he says otherwise; an email that asks him something, or a person's email Remy read only the start of, still shows.
 */
export class MailTaught {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_taught (n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, box TEXT NOT NULL, connection TEXT, sender TEXT NOT NULL, name TEXT NOT NULL, needs INTEGER NOT NULL, was TEXT NOT NULL)");
  }

  private last(id: string): { n: number; needs: boolean; was: string } | undefined {
    const row = this.sql.exec("SELECT n, needs, was FROM mail_taught WHERE id = ?", id).toArray()[0];
    return row && { n: Number(row.n), needs: Number(row.needs) === 1, was: String(row.was) };
  }

  /** Keeps his answer about an email. Returns the sender when this answer is the one that settled them. `hidden`: until when he had put the email away. */
  teach(item: Pick<Kept, "id" | "from" | "connection_key">, needs: boolean, hidden?: number): TaughtSender | undefined {
    const box = boxOf(item.id), sender = item.from?.id;
    const before = sender ? this.sender(box, sender)?.needs : undefined;
    const earlier = this.last(item.id);
    const was = JSON.stringify({ ...(earlier ? { n: earlier.n, needs: earlier.needs } : {}), ...(hidden === undefined ? {} : { hidden }) });
    this.sql.exec("DELETE FROM mail_taught WHERE id = ?", item.id);
    this.sql.exec("INSERT INTO mail_taught (n, id, box, connection, sender, name, needs, was) VALUES ((SELECT COALESCE(MAX(n), 0) + 1 FROM mail_taught), ?, ?, ?, ?, ?, ?, ?)", item.id, box, item.connection_key ?? null, sender ?? "", item.from?.name ?? "", needs ? 1 : 0, was);
    this.sql.exec("DELETE FROM mail_taught WHERE n NOT IN (SELECT n FROM mail_taught ORDER BY n DESC LIMIT ?)", KEEP);
    const after = sender ? this.sender(box, sender) : undefined;
    return after && after.needs !== before ? after : undefined;
  }

  /** Takes back his last answer about an email, so what he had said before it counts again. Returns until when he had put the email away. */
  undo(id: string): number | undefined {
    const said = this.last(id);
    if (!said) return undefined;
    const was = JSON.parse(said.was) as { n?: number; needs?: boolean; hidden?: number };
    if (was.n === undefined) this.sql.exec("DELETE FROM mail_taught WHERE id = ?", id);
    else this.sql.exec("UPDATE mail_taught SET n = ?, needs = ?, was = '{}' WHERE id = ?", was.n, was.needs ? 1 : 0, id);
    return was.hidden;
  }

  /** What he said about this very email. */
  says(id: string): boolean | undefined {
    return this.last(id)?.needs;
  }

  private sender(box: string, sender: string): TaughtSender | undefined {
    const [last, earlier] = this.sql.exec("SELECT name, needs, connection FROM mail_taught WHERE box = ? AND sender = ? ORDER BY n DESC LIMIT 2", box, sender).toArray();
    return earlier && last.needs === earlier.needs ? { box, ...(last.connection ? { connection_key: String(last.connection) } : {}), app: box.split(":")[0], id: sender, name: String(last.name), needs: Number(last.needs) === 1 } : undefined;
  }

  senders(): TaughtSender[] {
    return this.sql.exec("SELECT DISTINCT box, sender FROM mail_taught WHERE sender != ''").toArray()
      .flatMap(({ box, sender }) => this.sender(String(box), String(sender)) ?? []).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Forgets what he said about a sender in one mailbox, or in every mailbox of an app. */
  forget(box: string, sender: string): void {
    this.sql.exec("DELETE FROM mail_taught WHERE sender = ? AND (box = ? OR substr(box, 1, ?) = ?)", sender, box, box.length + 1, box + ":");
  }

  removeConnection(prefix: string): void {
    this.sql.exec("DELETE FROM mail_taught WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
  }

  /** Lays his answers over the mail list. */
  apply(rows: RecentMail[]): void {
    const senders = new Map(this.senders().map(({ box, id, needs }) => [box + ":" + id, needs]));
    for (const row of rows) {
      const said = this.says(row.id);
      const usual = said === undefined ? senders.get(boxOf(row.id) + ":" + row.from?.id) : undefined;
      if (said ?? (usual === true && row.unread)) {
        row.matters = true;
        if (!row.answered) row.needed = said ? "said" : "sender";
        row.reply_expected ||= null;
        row.why = said ? "You said this needs you" : "You said mail from " + (row.from?.name ?? "them") + " needs you";
      } else if (said === false || (usual === false && row.reply_expected !== true && !row.asks && !(row.clipped && row.reply_expected === null) && !ASK.test(row.title + "\n" + (row.snippet ?? "")))) {
        row.matters = false;
        row.reply_expected = false;
      }
    }
  }
}
