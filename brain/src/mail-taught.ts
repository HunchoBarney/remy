import type { Kept } from "./feed.ts";
import { ASK } from "./mail-kind.ts";
import type { Sql } from "./memory.ts";
import type { RecentMail } from "./recent-mail.ts";

const KEEP = 2_000;

export interface TaughtSender { app: string; id: string; name: string; needs: boolean }

/**
 * What he said about his mail: this email needs him, or it doesn't. That settles the email. When his last two answers about
 * a sender agree, they settle that sender's other mail too, until he says otherwise; an email that asks him something still shows.
 */
export class MailTaught {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_taught (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, app TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, needs INTEGER NOT NULL)");
  }

  /** Keeps his answer about an email, or takes it back with null. Returns the sender when this answer is the one that settled them. */
  teach(item: Pick<Kept, "id" | "app" | "from">, needs: boolean | null): TaughtSender | undefined {
    const sender = item.from?.id;
    const before = sender ? this.sender(item.app, sender)?.needs : undefined;
    this.sql.exec("DELETE FROM mail_taught WHERE id = ?", item.id);
    if (needs === null) return;
    this.sql.exec("INSERT INTO mail_taught (id, app, sender, name, needs) VALUES (?, ?, ?, ?, ?)", item.id, item.app, sender ?? "", item.from?.name ?? "", needs ? 1 : 0);
    this.sql.exec("DELETE FROM mail_taught WHERE n NOT IN (SELECT n FROM mail_taught ORDER BY n DESC LIMIT ?)", KEEP);
    const after = sender ? this.sender(item.app, sender) : undefined;
    return after && after.needs !== before ? after : undefined;
  }

  /** What he said about this very email. */
  says(id: string): boolean | undefined {
    const row = this.sql.exec("SELECT needs FROM mail_taught WHERE id = ?", id).toArray()[0];
    return row && Number(row.needs) === 1;
  }

  private sender(app: string, sender: string): TaughtSender | undefined {
    const [last, earlier] = this.sql.exec("SELECT name, needs FROM mail_taught WHERE app = ? AND sender = ? ORDER BY n DESC LIMIT 2", app, sender).toArray();
    return earlier && last.needs === earlier.needs ? { app, id: sender, name: String(last.name), needs: Number(last.needs) === 1 } : undefined;
  }

  senders(): TaughtSender[] {
    return this.sql.exec("SELECT DISTINCT app, sender FROM mail_taught WHERE sender != ''").toArray()
      .flatMap(({ app, sender }) => this.sender(String(app), String(sender)) ?? []).sort((a, b) => a.name.localeCompare(b.name));
  }

  forget(app: string, sender: string): void {
    this.sql.exec("DELETE FROM mail_taught WHERE app = ? AND sender = ?", app, sender);
  }

  removeConnection(prefix: string): void {
    this.sql.exec("DELETE FROM mail_taught WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
  }

  /** Lays his answers over the mail list. */
  apply(rows: RecentMail[]): void {
    const senders = new Map(this.senders().map(({ app, id, needs }) => [app + ":" + id, needs]));
    for (const row of rows) {
      const said = this.says(row.id);
      const usual = said === undefined ? senders.get(row.app + ":" + row.from?.id) : undefined;
      if (said ?? (usual === true && row.unread)) {
        row.matters = true;
        if (!row.answered) row.needed = true;
        row.reply_expected ||= null;
        row.why = said ? "You said this needs you" : "You said mail from " + (row.from?.name ?? "them") + " needs you";
      } else if (said === false || (usual === false && row.reply_expected !== true && !ASK.test(row.title + "\n" + (row.snippet ?? "")))) {
        row.matters = false;
        row.reply_expected = false;
      }
    }
  }
}
