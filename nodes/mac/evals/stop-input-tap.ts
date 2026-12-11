type Tap = {
  once(event: "close", callback: (code: number | null) => void): unknown;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
};

export function stopInputTap(tap: Tap, drained: () => boolean, timeoutMs = 1500) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      tap.kill("SIGKILL");
      resolve(false);
    }, timeoutMs);
    tap.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && drained());
    });
    if (!tap.kill("SIGTERM")) {
      clearTimeout(timer);
      resolve(false);
    }
  });
}
