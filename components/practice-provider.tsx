"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { apply, current, initial, practiceAssets, restore, type Event, type Ledger } from "@/features/buffer/practice.ts";
import { useNow, usePolled } from "@/features/buffer/use-buffer.ts";
import type { Market } from "@/deploy/cloudflare/market.ts";

const practiceLifetime = 20 * 60 * 60 * 1000;
const key = "buffer:practice:v2";
const Context = createContext<{
  state: Ledger; ready: boolean; error: string; act: (action: Event | "reset") => boolean;
  market: Market; loading: boolean; refresh: () => void;
} | null>(null);
export const usePractice = () => useContext(Context);

export function PracticeProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initial);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const journal = useRef({ events: [] as string[], expires: 0 });
  const ledger = useRef(initial);
  const now = useNow();
  const feed = usePolled<Market>(async () => {
    const response = await fetch("/api/market", { cache: "no-store", signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw Error("Quotes unavailable");
    return (await response.json()).market;
  }, 60_000, "market");
  const market = current(feed.data, now);

  function expire() {
    if (!journal.current.expires || Date.now() < journal.current.expires) return false;
    journal.current = { events: [], expires: 0 };
    ledger.current = initial;
    setState(initial);
    setError("Practice reset after 20 hours to clear cached market data.");
    try { sessionStorage.removeItem(key); } catch { /* Storage unavailable. */ }
    return true;
  }
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(key);
      if (saved) {
        const list = JSON.parse(saved);
        if (!Number.isSafeInteger(list.expires) || list.expires <= 0 || list.expires > Date.now() + practiceLifetime) throw Error();
        journal.current = list;
        if (!expire()) {
          ledger.current = restore(list.events);
          setState(ledger.current);
        }
      }
    } catch {
      journal.current = { events: [], expires: 0 };
      setError("Could not restore this tab’s practice history. A new example is ready.");
    }
    setReady(true);
    const resume = () => { expire(); if (!document.hidden) feed.refresh(); };
    const timer = setInterval(expire, 30_000);
    document.addEventListener("visibilitychange", resume);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", resume); };
  }, [feed.refresh]);

  function act(action: Event | "reset") {
    if (expire()) return false;
    try {
      if (action !== "reset" && ["buy", "fill", "provide", "release"].includes(action.kind)) {
        const quotes = current(feed.data, Math.floor(Date.now() / 1000));
        const tape: Event["market"] = {};
        for (const {symbol} of practiceAssets) {
          if (action.kind === "buy" && symbol !== action.symbol) continue;
          if (action.kind !== "buy" && !ledger.current.open.some(p => p.symbol === symbol)) continue;
          const q = quotes[symbol];
          if (q) tape[symbol] = { price: q.price, volBps: q.volBps, asOf: q.asOf };
        }
        action = { ...action, market: tape };
      }
      const next = action === "reset" ? initial : apply(ledger.current, action);
      if (action === "reset") journal.current = { events: [], expires: 0 };
      else {
        journal.current.expires ||= Date.now() + practiceLifetime;
        journal.current.events.push(JSON.stringify(action, (_, v) => typeof v === "bigint" ? v.toString() : v));
      }
      ledger.current = next;
      setState(next);
      setError("");
      try {
        if (action === "reset") sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, JSON.stringify(journal.current));
      } catch { setError("Practice history will be lost on reload. Browser storage is unavailable."); }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the practice amount.");
      return false;
    }
  }
  return <Context.Provider value={{ state, ready, error, act, market, loading: !feed.data && !feed.error, refresh: feed.refresh }}>{children}</Context.Provider>;
}
