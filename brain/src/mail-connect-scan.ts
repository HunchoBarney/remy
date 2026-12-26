import { CONNECT_CALENDAR_DAYS } from "./connect-calendar.ts";
import { MAIL_WINDOW_DAYS, type MailProvider } from "./mail-source.ts";

const DEADLINE_MS = 60_000;
const KEY = "mailConnectScan";
const SOURCES = ["outlook", "gmail", "googlecalendar"] as const;
export type ConnectScanSource = MailProvider | "googlecalendar";
const key = (source: ConnectScanSource) => source === "outlook" ? KEY : KEY + ":" + source;

/** The kinds of find the first-run picker shows as tiles (KAR-503); a scan counts its offers by these. */
export const SCAN_TYPES = ["travel", "event", "bill", "renewal", "delivery", "appointment", "invite", "reply", "promise"] as const;
export type ScanType = typeof SCAN_TYPES[number];

/** The picker type an offer's rule stands for: `calendar.connect` is an invite, `gmail.reply` a reply, and a per-type rule `<app>.<type>` its type. */
export function scanType(rule: string): ScanType | undefined {
  if (rule === "calendar.connect") return "invite";
  const last = rule.slice(rule.lastIndexOf(".") + 1);
  return (SCAN_TYPES as readonly string[]).includes(last) ? last as ScanType : undefined;
}

/** How many of these offers there are of each picker type, leaving out offers of no type. */
export function countByType(rules: readonly string[]): Partial<Record<ScanType, number>> {
  const counts: Partial<Record<ScanType, number>> = {};
  for (const rule of rules) {
    const type = scanType(rule);
    if (type) counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

export interface MailScanFrame {
  type: "scan";
  scan: string;
  source: ConnectScanSource;
  connection_key?: string;
  state: "running" | "partial" | "done" | "failed";
  read: number;
  found: number;
  window_days: number;
  started_at: number;
  connected_at: number;
  first_offer_at?: number;
  deadline_at: number;
  retry?: true;
  /** Settled frames only: the offers found, by picker type, for types with any. */
  found_by?: Partial<Record<ScanType, number>>;
}

interface ScanResult {
  read: number;
  found: number;
  incomplete: boolean;
  /** Incomplete only because there is more than one scan reads, so there is nothing to try again. */
  capped?: boolean;
  foundBy?: Partial<Record<ScanType, number>>;
}
type ScanRecord = MailScanFrame & { generation?: string };

export class MailConnectScan {
  private readonly running = new Map<ConnectScanSource, { frame: MailScanFrame; work: Promise<void>; stop: AbortController }>();
  private readonly versions = new Map<ConnectScanSource, number>();

  constructor(private readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">, private readonly now = Date.now) {}

  async cancel(source?: ConnectScanSource): Promise<void> {
    const scans = (source ? [source] : SOURCES).map((one) => {
      this.advance(one);
      const scan = this.running.get(one);
      scan?.stop.abort();
      return scan;
    });
    await Promise.allSettled(scans.map((scan) => scan?.work ?? Promise.resolve()));
  }

  async clear(source?: ConnectScanSource): Promise<void> {
    const stopped = this.cancel(source);
    const versions = new Map(this.versions);
    await stopped;
    await Promise.all((source ? [source] : SOURCES).map((one) =>
      versions.get(one) === this.versions.get(one) ? this.storage.delete(key(one)) : undefined));
  }

  async status(id?: string, visible: (source: ConnectScanSource) => boolean = () => true): Promise<MailScanFrame | undefined> {
    const scans = await Promise.all(SOURCES.filter(visible).map(async (source) => {
      const stored = await this.record(source);
      if (!stored) return this.running.get(source)?.frame;
      const { generation: _, ...frame } = stored;
      return this.running.get(source)?.frame ?? frame;
    }));
    return scans.filter((frame): frame is MailScanFrame => frame !== undefined && (id === undefined || frame.scan === id))
      .sort((a, b) => b.started_at - a.started_at)[0];
  }

  private async record(source: ConnectScanSource): Promise<ScanRecord | undefined> {
    const stored = await this.storage.get<ScanRecord>(key(source));
    return stored?.state === "running" ? { ...stored, state: "failed", retry: true } : stored;
  }

  private advance(source: ConnectScanSource): number {
    const version = (this.versions.get(source) ?? 0) + 1;
    this.versions.set(source, version);
    return version;
  }

  async retry(source: ConnectScanSource, id: string, generation: string | undefined,
    start: () => MailScanFrame | undefined, authorized?: () => Promise<boolean>): Promise<MailScanFrame | undefined> {
    const version = this.versions.get(source);
    const stored = await this.record(source);
    if (!stored?.retry || stored.scan !== id || stored.generation !== generation) return;
    if (authorized && !await authorized()) return;
    if (this.running.has(source) || this.versions.get(source) !== version) return;
    return start();
  }

  start(source: ConnectScanSource, connectedAt: number, scan: (signal: AbortSignal, cancel: AbortSignal, progress: (read: number) => void) => Promise<ScanResult>,
    emit: (frame: MailScanFrame) => void, generation?: string, connectionKey?: string) {
    const running = this.running.get(source);
    if (running) return running;
    this.advance(source);
    const started = this.now();
    const frame = { type: "scan", scan: crypto.randomUUID(), source, state: "running", read: 0, found: 0,
      ...(connectionKey ? { connection_key: connectionKey } : {}),
      window_days: source === "googlecalendar" ? CONNECT_CALENDAR_DAYS : MAIL_WINDOW_DAYS,
      started_at: started, connected_at: connectedAt, deadline_at: started + DEADLINE_MS } satisfies MailScanFrame;
    const stop = new AbortController();
    const deadline = new AbortController();
    const signal = AbortSignal.any([stop.signal, deadline.signal]);
    const progress = (read: number) => {
      const active = this.running.get(source);
      if (signal.aborted || active?.frame.scan !== frame.scan || active.frame.state !== "running" || read <= active.frame.read) return;
      active.frame = { ...active.frame, read };
      emit(active.frame);
    };
    const work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await this.storage.put(key(source), generation === undefined ? frame : { ...frame, generation } satisfies ScanRecord);
        if (stop.signal.aborted) return;
        emit(frame);
        const result = await Promise.race([Promise.resolve().then(() => scan(signal, stop.signal, progress)), new Promise<ScanResult>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          timer = setTimeout(() => deadline.abort(), Math.max(0, frame.deadline_at - this.now()));
        })]).catch((): ScanResult => ({ read: 0, found: 0, incomplete: true }));
        if (stop.signal.aborted) return;
        const { read, found, incomplete, capped, foundBy } = result;
        const settled: MailScanFrame = { ...frame, state: !incomplete ? "done" : read || found ? "partial" : "failed",
          read, found, ...(found ? { first_offer_at: this.now() } : {}), ...(incomplete && !capped ? { retry: true } : {}),
          ...(found && foundBy && Object.keys(foundBy).length ? { found_by: foundBy } : {}) };
        await this.storage.put(key(source), generation === undefined ? settled : { ...settled, generation } satisfies ScanRecord);
        if (stop.signal.aborted) return;
        const active = this.running.get(source);
        if (active?.frame.scan === frame.scan) active.frame = settled;
        emit(settled);
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => { this.running.delete(source); });
    const active = { frame, work, stop };
    this.running.set(source, active);
    return active;
  }
}
