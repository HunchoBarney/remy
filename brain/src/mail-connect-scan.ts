import { MAIL_WINDOW_DAYS, type MailProvider } from "./mail-source.ts";

const DEADLINE_MS = 60_000;
const KEY = "mailConnectScan";

export interface MailScanFrame {
  type: "scan";
  scan: string;
  source: MailProvider;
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
  private running?: { frame: MailScanFrame; work: Promise<void>; stop: AbortController };

  constructor(private readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">, private readonly now = Date.now) {}

  async cancel(): Promise<void> {
    const running = this.running;
    running?.stop.abort();
    await running?.work.catch(() => {});
  }

  async clear(): Promise<void> {
    await this.cancel();
    await this.storage.delete(KEY);
  }

  async status(): Promise<MailScanFrame | undefined> {
    const stored = this.running ? undefined : await this.storage.get<MailScanFrame>(KEY);
    if (this.running) return this.running.frame;
    if (stored?.state === "running") return { ...stored, state: "failed", retry: true };
    return stored;
  }

  start(source: MailProvider, connectedAt: number, scan: (signal: AbortSignal) => Promise<ScanResult>, emit: (frame: MailScanFrame) => void) {
    if (this.running) return this.running;
    const started = this.now();
    const frame = { type: "scan", scan: crypto.randomUUID(), source, state: "running", read: 0, found: 0,
      window_days: MAIL_WINDOW_DAYS, started_at: started, connected_at: connectedAt, deadline_at: started + DEADLINE_MS } satisfies MailScanFrame;
    const stop = new AbortController();
    const work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await this.storage.put(KEY, frame);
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
        await this.storage.put(KEY, settled);
        if (this.running?.frame.scan === frame.scan) this.running.frame = settled;
        emit(settled);
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => { this.running = undefined; });
    return this.running = { frame, work, stop };
  }
}
