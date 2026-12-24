import { useEffect, useRef } from "react";
import { siteConfig } from "@/site.config";

const SITE_KEY =
  (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) ||
  (import.meta.env.DEV
    ? "1x00000000000000000000AA"
    : siteConfig.turnstileSiteKey);

type Turnstile = {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      appearance: "interaction-only";
      action: string;
      callback: (value: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
      "timeout-callback": () => void;
    },
  ): string;
  reset(id: string): void;
  remove(id: string): void;
};

const getApi = () => (window as Window & { turnstile?: Turnstile }).turnstile;
let loading: Promise<Turnstile> | undefined;

function loadTurnstile() {
  const api = getApi();
  if (api) return Promise.resolve(api);
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      loading = undefined;
      script.remove();
      reject(new Error("Turnstile didn't load"));
    };
    script.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => {
      const service = getApi();
      if (service) resolve(service);
      else fail();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return loading;
}

export function useTurnstile(action: "waitlist" | "reservation") {
  const region = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const token = useRef("");
  const waiting = useRef<((value: string) => void) | null>(null);
  const started = useRef(false);
  const available = useRef(false);

  const receive = (value: string) => {
    token.current = value;
    waiting.current?.(value);
    waiting.current = null;
  };

  useEffect(() => {
    return () => {
      if (widget.current) getApi()?.remove(widget.current);
      widget.current = null;
      started.current = false;
      available.current = false;
      receive("");
    };
  }, []);

  const start = () => {
    if (started.current) return;
    started.current = true;
    available.current = true;
    const fail = () => {
      available.current = false;
      receive("");
    };
    void loadTurnstile()
      .then((api) => {
        if (!region.current || widget.current) return;
        widget.current = api.render(region.current, {
          sitekey: SITE_KEY,
          appearance: "interaction-only",
          action,
          callback: receive,
          "expired-callback": () => {
            token.current = "";
          },
          "error-callback": fail,
          "timeout-callback": fail,
        });
      })
      .catch(() => {
        started.current = false;
        fail();
      });
  };

  const getToken = () => {
    start();
    if (token.current || !available.current) {
      return Promise.resolve(token.current);
    }
    return new Promise<string>((resolve) => {
      const timer = window.setTimeout(() => receive(""), 10_000);
      waiting.current = (value) => {
        window.clearTimeout(timer);
        resolve(value);
      };
    });
  };

  const reset = () => {
    receive("");
    if (widget.current) {
      available.current = true;
      getApi()?.reset(widget.current);
    }
  };

  return { region, start, getToken, reset };
}
