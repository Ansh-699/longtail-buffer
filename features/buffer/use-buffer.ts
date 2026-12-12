"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { address, type Instruction } from "@solana/kit";
import type { Executed, SigningWallet } from "rollup-kit-web";

import { configured } from "./config.ts";
import { fetchBase, fetchRollup, program, sendRelayed, sendRollup, type Base, type Rollup } from "./chain.ts";

/**
 * Calls `read` now and every `intervalMs`. A change of `key` drops the old
 * value; `refresh` restarts the loop so the next read happens at once.
 */
export function usePolled<T>(read: () => Promise<T>, intervalMs: number, key: string, enabled = true) {
  const [state, setState] = useState<{ key: string; value: T | null; error: string | null }>({ key, value: null, error: null });
  const [restart, setRestart] = useState(0);
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      watchdog = setTimeout(() => {
        if (!cancelled) setState({ key, value: null, error: "The latest reading is overdue. Check your connection." });
      }, 10_000);
      try {
        const value = await readRef.current();
        if (!cancelled) setState({ key, value, error: null });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        if (!cancelled) setState((previous) => ({ key, value: previous.key === key ? previous.value : null, error }));
      }
      clearTimeout(watchdog);
      if (!cancelled) timer = setTimeout(loop, intervalMs);
    };
    void loop();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
    };
  }, [key, intervalMs, restart, enabled]);

  const refresh = useCallback(() => setRestart((n) => n + 1), []);
  return { data: state.key === key ? state.value : null, error: state.key === key ? state.error : null, refresh };
}

/** The board, the series, the pool and the viewer's account, from the rollup once a second. */
export const useRollup = (owner: string | null) => usePolled<Rollup>(() => fetchRollup(owner), 1000, owner ?? "", configured());

/** Wallet balance, deposits and the config, from Solana every four seconds. */
export const useBase = (owner: string | null) => usePolled<Base>(() => fetchBase(owner), 4000, owner ?? "", configured());

/** A clock in unix seconds that ticks once a second. */
export function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export interface Activity {
  id: number;
  label: string;
  layer: "Solana" | "Rollup";
  status: "pending" | "ok" | "failed";
  ms?: number;
  signature?: string;
  error?: string;
}

/** Runs transactions one at a time and keeps what happened to each. */
export function useActions(wallet: SigningWallet, getToken: () => Promise<string | null>, afterwards: () => void) {
  const [log, setLog] = useState<Activity[]>([]);
  const [busy, setBusy] = useState(false);
  const next = useRef(0);
  const pending = useRef(false);

  const run = useCallback(
    async (label: string, layer: Activity["layer"], send: () => Promise<Executed>): Promise<boolean> => {
      if (pending.current) return false;
      pending.current = true;
      const id = (next.current += 1);
      const update = (patch: Partial<Activity>) => setLog((entries) => entries.map((e) => (e.id === id ? { ...e, ...patch } : e)));
      setLog((entries) => [{ id, label, layer, status: "pending" as const }, ...entries].slice(0, 20));
      setBusy(true);
      try {
        update({ status: "ok", ...(await send()) });
        return true;
      } catch (e) {
        update({ status: "failed", error: e instanceof Error ? e.message : String(e), signature: (e as { signature?: string }).signature });
        return false;
      } finally {
        pending.current = false;
        setBusy(false);
        afterwards();
      }
    },
    [afterwards],
  );

  const owner = () => {
    if (!wallet.address) throw new Error("Sign in to continue.");
    return address(wallet.address);
  };
  const rollup = (label: string, build: (p: Awaited<ReturnType<typeof program>>) => Promise<Instruction> | Instruction) =>
    run(label, "Rollup", async () => sendRollup(wallet, [await build(await program())]));

  return {
    log,
    busy,
    /** One signature: opens the account if needed and deposits, both paid by the relayer. */
    deposit: (amount: bigint, hasAccount: boolean) =>
      run(hasAccount ? "Deposit" : "Open account and deposit", "Solana", async () =>
        sendRelayed(wallet, await getToken(), async (payer) => {
          const p = await program();
          const deposit = await p.deposit({ owner: owner(), amount });
          return hasAccount ? [deposit] : [await p.openAccount({ payer, owner: owner() }), deposit];
        }),
      ),
    buy: (slot: number, tier: number, notional: bigint, minCapBps: number) => rollup("Buy", (p) => p.buy({ owner: owner(), slot, tier, notional, minCapBps })),
    requestExit: (index: number, minOut: bigint) => rollup("Request exit", (p) => p.requestExit({ owner: owner(), index, minOut })),
    cancelExit: (index: number) => rollup("Cancel exit", (p) => p.cancelExit({ owner: owner(), index })),
    withdraw: (amount: bigint) => rollup("Withdraw", async (p) => {
      // The rollup debits immediately. Recheck the L1 destination before signing.
      const address = owner();
      if (!(await fetchBase(address)).payoutReady) throw new Error("Restore your wallet’s USDC account before withdrawing.");
      return p.requestWithdrawal({ owner: address, amount });
    }),
    lpDeposit: (amount: bigint) => rollup("Add to the pool", (p) => p.lpDeposit({ owner: owner(), amount })),
    lpRequestRedeem: (shares: bigint) => rollup("Request redemption", (p) => p.lpRequestRedeem({ owner: owner(), shares })),
    lpRedeem: () => rollup("Redeem", (p) => p.lpRedeem({ owner: owner() })),
  };
}
