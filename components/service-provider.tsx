"use client";

import { createContext, useContext } from "react";

import { BUFFER_CONFIG } from "@/features/buffer/config.ts";
import { onchainUsed } from "@/features/buffer/model.ts";
import { useNow, usePolled } from "@/features/buffer/use-buffer.ts";

/** What `GET /api/service` passes through from the price service. Every field can be absent. */
export interface ServiceStatus {
  market?: unknown;
  quotes?: unknown;
  feePayer?: { paused?: boolean; shortLamports?: number; rollupLamports?: number; minLamports?: number; checkedAt?: number } | null;
  reporters?: { asset?: string; status?: { lastLandedAt?: number | null; stopped?: string | null; onchainAgeS?: number | null } | null }[];
  checkpoint?: { finishedAt?: number; everyS?: number; soonestS?: number; nextRoutineAt?: number; nextEarliestAt?: number; waiting?: boolean } | null;
  edgeBps?: number;
  attribution?: string;
}

interface Reading {
  status: ServiceStatus;
  /** The server's clock when it answered, unix seconds, and this tab's monotonic clock then. */
  at: number;
  seen: number;
}

/** A reporter that has landed nothing for this long counts as not responding. */
const REPORTER_SILENCE_S = 30;

const Context = createContext<{ reading: Reading | null; error: string | null }>({ reading: null, error: null });

async function read(): Promise<Reading> {
  const response = await fetch(BUFFER_CONFIG.statusUrl, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error("The price service is not responding");
  const status = (await response.json()) as ServiceStatus;
  // The server's own clock, so a wrong device clock cannot make a live service look silent.
  const stamped = Date.parse(response.headers.get("date") ?? "");
  return { status, at: Math.floor((Number.isFinite(stamped) ? stamped : Date.now()) / 1000), seen: performance.now() };
}

/** Asks the price service how it is every ten seconds, for every page. */
export function ServiceProvider({ children }: { children: React.ReactNode }) {
  const { data, error } = usePolled<Reading>(read, 10_000, BUFFER_CONFIG.statusUrl);
  return <Context.Provider value={{ reading: data, error }}>{children}</Context.Provider>;
}

export interface Service {
  status: ServiceStatus | null;
  /** The service's clock now, unix seconds; `null` before its first answer. */
  now: number | null;
  /** The fee account cannot pay for a checkpoint: nothing is begun, so every action waits. */
  paused: boolean;
  /** No answer, or no price post landed in the last 30 seconds: nothing can be bought. */
  down: boolean;
  /** When the last price post landed, unix seconds. */
  landedAt: number | null;
  checkpoint: NonNullable<ServiceStatus["checkpoint"]> | null;
}

export function useService(): Service {
  const { reading, error } = useContext(Context);
  // Re-render each second, so silence is noticed between two answers.
  useNow();
  if (!reading) return { status: null, now: null, paused: false, down: error !== null, landedAt: null, checkpoint: null };
  const now = reading.at + Math.floor(Math.max(0, performance.now() - reading.seen) / 1000);
  const landed = (reading.status.reporters ?? []).map((reporter) => reporter.status?.lastLandedAt ?? 0).filter((at) => at > 0);
  const landedAt = landed.length ? Math.max(...landed) : null;
  return {
    status: reading.status,
    now,
    paused: reading.status.feePayer?.paused === true,
    down: landedAt === null || now - landedAt > REPORTER_SILENCE_S,
    landedAt,
    checkpoint: reading.status.checkpoint ?? null,
  };
}

/** Whether the service says it read an on-chain price. Without one, no page shows GeckoTerminal data and none credits it. */
export const useOnchain = (): boolean => onchainUsed(useContext(Context).reading?.status.market);

export const PAUSED_NOTICE = "Paused: the service's fee account is unfunded. Buying, exits and withdrawals resume when it is topped up.";
export const DOWN_NOTICE = "The price service is not responding";
