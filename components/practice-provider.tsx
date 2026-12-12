"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { apply, initial, restore, type Event, type Ledger } from "@/features/buffer/practice.ts";

const key = "buffer:practice:v1";
const Context = createContext<{ state: Ledger; ready: boolean; error: string; act: (action: Event | "reset") => boolean } | null>(null);
export const usePractice = () => useContext(Context);

export function PracticeProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initial);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const events = useRef<string[]>([]);
  const current = useRef(initial);
  useEffect(() => {
    try {
      const list = JSON.parse(sessionStorage.getItem(key) ?? "[]");
      current.current = restore(list);
      events.current = list;
      setState(current.current);
    } catch {
      setError("Could not restore this tab’s practice history. A new example is ready.");
    }
    setReady(true);
  }, []);

  function act(action: Event | "reset") {
    try {
      const next = action === "reset" ? initial : apply(current.current, action);
      events.current = action === "reset" ? [] : [...events.current, JSON.stringify(action, (_, v) => typeof v === "bigint" ? v.toString() : v)];
      current.current = next;
      setState(next);
      setError("");
      try { sessionStorage.setItem(key, JSON.stringify(events.current)); }
      catch { setError("Practice history will be lost on reload. Browser storage is unavailable."); }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the practice amount.");
      return false;
    }
  }
  return <Context.Provider value={{ state, ready, error, act }}>{children}</Context.Provider>;
}

