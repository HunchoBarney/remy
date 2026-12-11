type Tap = {
  once(event: "close", callback: (code: number | null) => void): unknown;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
};

/** stopped: clean exit after its final drain marker. ended-unverified: the tap is gone but its last records are not
 * proven. unconfirmed: no exit was observed even after SIGKILL, so observation may still be running. */
export type TapStop = "stopped" | "ended-unverified" | "unconfirmed";

export function stopInputTap(tap: Tap, drained: () => boolean, timeoutMs = 1500, killMs = 1500) {
  return new Promise<TapStop>((resolve) => {
    let forced = false, done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: TapStop) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve(result);
    };
    const force = () => {
      forced = true;
      tap.kill("SIGKILL");
      grace = setTimeout(() => finish("unconfirmed"), killMs);
    };
    const timer = setTimeout(force, timeoutMs);
    tap.once("close", (code) => finish(!forced && code === 0 && drained() ? "stopped" : "ended-unverified"));
    if (!tap.kill("SIGTERM")) { clearTimeout(timer); force(); }
  });
}
