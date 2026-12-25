/** Which conversations have something he hasn't looked at on this Mac. Everything before the first open counts as seen. */
export class Seen {
  private at: Record<string, number> = {}
  private since = 0
  constructor() {
    try { const kept = JSON.parse(localStorage.getItem("remy.seen") ?? "null"); if (kept) ({ at: this.at, since: this.since } = kept) } catch { /* Nothing kept yet. */ }
  }
  begin(times: number[]) { if (!this.since) { this.since = Math.max(1, ...times); this.keep() } }
  unread = (id: string, at: number) => at > (this.at[id] ?? this.since)
  look(id: string, at: number) { if (this.unread(id, at)) { this.at[id] = at; this.keep() } }
  private keep() {
    const latest = Object.entries(this.at).sort((a, b) => b[1] - a[1]).slice(0, 300)
    try { localStorage.setItem("remy.seen", JSON.stringify({ at: Object.fromEntries(latest), since: this.since })) } catch { /* Kept for this window only. */ }
  }
}
