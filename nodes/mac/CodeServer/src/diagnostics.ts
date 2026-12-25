import { Mask } from "../../../../runner/src/output.ts";

const LINE_BYTES = 2048;
const BUDGET_BYTES = 256 * 1024;

/**
 * Bounded stderr. Known secrets are masked; once the budget is spent the rest is
 * dropped with one note, so a chatty child cannot fill Swift's log.
 */
export class Diagnostics {
  private spent = 0;
  private exhausted = false;
  private readonly secrets = new Set<string>();

  private readonly write: (text: string) => void;

  constructor(write: (text: string) => void = (text) => process.stderr.write(text)) {
    this.write = write;
  }

  redact(secret: string) {
    if (secret.length >= 8) this.secrets.add(secret);
  }

  /** Text without the known secrets, for what a command printed. */
  hide(text: string): string {
    const mask = new Mask(this.secrets);
    return mask.add(text) + mask.end();
  }

  log(message: string) {
    if (this.exhausted) return;
    let text = message;
    for (const secret of this.secrets) text = text.replaceAll(secret, "[redacted]");
    if (text.length > LINE_BYTES) text = `${text.slice(0, LINE_BYTES)}…`;
    const line = `remy-code-server: ${text}\n`;
    if (this.spent + line.length > BUDGET_BYTES) {
      this.exhausted = true;
      this.write("remy-code-server: diagnostics budget spent; further output dropped\n");
      return;
    }
    this.spent += line.length;
    this.write(line);
  }

  /**
   * Forwards a child's output line by line through the same budget. T3 logs
   * records as `[time] LEVEL ...` plus indented continuation lines; only warnings
   * and errors are kept.
   */
  pipe(stream: NodeJS.ReadableStream, label: string) {
    let pending = "";
    let keep = true;
    const forward = (line: string) => {
      const level = /^\[[\d:.]+\] ([A-Z]+)/.exec(line)?.[1];
      if (level !== undefined) keep = level !== "INFO" && level !== "DEBUG" && level !== "TRACE";
      else if (!/^\s/.test(line)) keep = true;
      if (keep) this.log(`${label}: ${line}`);
    };
    stream.setEncoding?.("utf8");
    stream.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > LINE_BYTES) pending = pending.slice(-LINE_BYTES);
      for (const line of lines) if (line.trim()) forward(line);
    });
  }
}
