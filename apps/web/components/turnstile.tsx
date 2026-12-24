"use client";
import { useEffect, useRef, useState } from "react";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, o: Record<string, unknown>) => string;
      reset: (id?: string) => void;
      remove: (id?: string) => void;
    };
  }
}

/**
 * Cloudflare Turnstile widget (explicit rendering). The page loads api.js with its CSP nonce
 * (app/login/page.tsx); this renders the widget and reports each token, which is single-use:
 * call reset() after every request that spent it.
 */
export function useTurnstile(siteKey: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useRef<string | undefined>(undefined);
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    if (!siteKey) return;
    let stopped = false;
    const mount = () => {
      if (stopped || !ref.current) return;
      if (!window.turnstile) return void setTimeout(mount, 100);
      id.current = window.turnstile.render(ref.current, {
        sitekey: siteKey,
        action: "sitesense-login",
        callback: (t: string) => setToken(t),
        "expired-callback": () => setToken(null),
        "error-callback": () => setToken(null),
      });
    };
    mount();
    return () => {
      stopped = true;
      if (id.current) window.turnstile?.remove(id.current);
    };
  }, [siteKey]);
  return {
    enabled: !!siteKey,
    token,
    widget: siteKey ? <div ref={ref} className="min-h-[65px]" /> : null,
    headers: (): Record<string, string> => (token ? { "x-captcha-response": token } : {}),
    reset: () => {
      setToken(null);
      if (id.current) window.turnstile?.reset(id.current);
    },
  };
}
