import { CONNECT_CALENDAR_DAYS } from "./connect-calendar.ts";
import { MAIL_WINDOW_DAYS, type MailProvider } from "./mail-source.ts";

const DEADLINE_MS = 60_000;
const KEY = "mailConnectScan";
const SOURCES = ["outlook", "gmail", "googlecalendar"] as const;
export type ConnectScanSource = MailProvider | "googlecalendar";
const key = (source: ConnectScanSource) => source === "outlook" ? KEY : KEY + ":" + source;

export interface MailScanFrame {
  type: "scan";
  scan: string;
  source: ConnectScanSource;
  state: "running" | "partial" | "done" | "failed";
  read: number;
  found: number;
  window_days: number;
  started_at: number;
  connected_at: number;
  first_offer_at?: number;
  deadline_at: number;
  retry?: true;
}

interface ScanResult {
  read: number;
  found: number;
  incomplete: boolean;
}

export class MailConnectScan {
  private readonly running = new Map<ConnectScanSource, { frame: MailScanFrame; work: Promise<void>; stop: AbortController }>();

  constructor(private readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">, private readonly now = Date.now) {}

  async cancel(source?: ConnectScanSource): Promise<void> {
    const scans = source ? [this.running.get(source)] : [...this.running.values()];
    for (const scan of scans) scan?.stop.abort();
    await Promise.allSettled(scans.map((scan) => scan?.work));
  }

  async clear(source?: ConnectScanSource): Promise<void> {
    await this.cancel(source);
    await Promise.all((source ? [source] : SOURCES).map((one) => this.storage.delete(key(one))));
  }

  async status(id?: string, visible: (source: ConnectScanSource) => boolean = () => true): Promise<MailScanFrame | undefined> {
    const scans = await Promise.all(SOURCES.filter(visible).map(async (source) => {
      const stored = await this.storage.get<MailScanFrame>(key(source));
      return this.running.get(source)?.frame ?? (stored?.state === "running" ? { ...stored, state: "failed" as const, retry: true as const } : stored);
    }));
    return scans.filter((frame): frame is MailScanFrame => frame !== undefined && (id === undefined || frame.scan === id))
      .sort((a, b) => b.started_at - a.started_at)[0];
  }

  start(source: ConnectScanSource, connectedAt: number, scan: (signal: AbortSignal) => Promise<ScanResult>, emit: (frame: MailScanFrame) => void) {
    const running = this.running.get(source);
    if (running) return running;
    const started = this.now();
    const frame = { type: "scan", scan: crypto.randomUUID(), source, state: "running", read: 0, found: 0,
      window_days: source === "googlecalendar" ? CONNECT_CALENDAR_DAYS : MAIL_WINDOW_DAYS,
      started_at: started, connected_at: connectedAt, deadline_at: started + DEADLINE_MS } satisfies MailScanFrame;
    const stop = new AbortController();
    const work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await this.storage.put(key(source), frame);
        if (stop.signal.aborted) return;
        emit(frame);
        let timedOut = false;
        const result = await Promise.race([Promise.resolve().then(() => scan(stop.signal)), new Promise<ScanResult>((_, reject) => {
          stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
          timer = setTimeout(() => {
            timedOut = true;
            stop.abort();
          }, Math.max(0, frame.deadline_at - this.now()));
        })]).catch((): ScanResult => ({ read: 0, found: 0, incomplete: true }));
        if (stop.signal.aborted && !timedOut) return;
        const { read, found, incomplete } = result;
        const settled: MailScanFrame = { ...frame, state: !incomplete ? "done" : read || found ? "partial" : "failed",
          read, found, ...(found ? { first_offer_at: this.now() } : {}), ...(incomplete ? { retry: true } : {}) };
        await this.storage.put(key(source), settled);
        if (stop.signal.aborted && !timedOut) return;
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
