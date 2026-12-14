"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { address, type Instruction } from "@solana/kit";
import type { Executed, SigningWallet } from "rollup-kit-web";

import { TOKEN, configured } from "./config.ts";
import { fetchActivity, fetchBase, fetchRollup, program, relayer, sendRelayed, sendRollup, sponsor, type Base, type ChainEvent, type Rollup, type Sponsor } from "./chain.ts";

/**
 * Calls `read` now and every `intervalMs`. A change of `key` drops the old
 * value; `refresh` restarts the loop so the next read happens at once.
 * Nothing is read while the tab is hidden: the loop stops there and starts
 * again, with a read at once, when the tab is shown.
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
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      if (cancelled || reading || document.hidden) return;
      reading = true;
      try {
        const value = await readRef.current();
        if (!cancelled) setState({ key, value, error: null });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        if (!cancelled) setState({ key, value: null, error });
      }
      reading = false;
      if (!cancelled) timer = setTimeout(loop, intervalMs);
    };
    const shown = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      void loop();
    };
    document.addEventListener("visibilitychange", shown);
    void loop();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [key, intervalMs, restart, enabled]);

  const refresh = useCallback(() => setRestart((n) => n + 1), []);
  return { data: state.key === key ? state.value : null, error: state.key === key ? state.error : null, refresh };
}

/** The board, the series, the pool and the viewer's account, from the rollup once a second. */
export const useRollup = (owner: string | null) => usePolled<Rollup>(() => fetchRollup(owner), 1000, owner ?? "", configured());

/** Wallet balance, deposits and the config, from Solana every four seconds. */
export const useBase = (owner: string | null) => usePolled<Base>(() => fetchBase(owner), 4000, owner ?? "", configured());

/** The last rollup transactions that touched the viewer's account; nothing without a viewer. */
export const useActivity = (owner: string | null) =>
  usePolled<ChainEvent[]>(() => (owner ? fetchActivity(owner) : Promise.resolve([])), 15_000, `activity:${owner ?? ""}`, configured() && !!owner);

/**
 * The sponsor: the key that pays the fee and the rent of relayed
 * transactions, and how many new accounts it will still pay for today.
 * Asked once a minute; `null` until the relayer answers.
 */
export const useSponsor = () => usePolled<Sponsor>(sponsor, 60_000, "sponsor", configured()).data;

/** A price history for an asset from this site's chart route, as `[unix ms, price]`; empty until it answers. */
export function useChart(symbol: string | undefined): [number, number][] {
  const [chart, setChart] = useState<{ symbol: string; points: [number, number][] } | null>(null);
  useEffect(() => {
    if (!symbol || !configured()) return;
    let alive = true;
    fetch(`/api/chart/${symbol}`)
      .then((response) => (response.ok ? response.json() : { points: [] }))
      .then((body: { points?: [number, number][] }) => alive && setChart({ symbol, points: Array.isArray(body.points) ? body.points : [] }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [symbol]);
  return chart && chart.symbol === symbol ? chart.points : [];
}

/** Age prices even during a stalled read, without relying on the device clock for network time. */
export function useNow(rollup?: Rollup | null): number {
  const [now, setNow] = useState(() => ({ device: Date.now(), elapsed: performance.now() }));
  useEffect(() => {
    const timer = setInterval(() => setNow({ device: Date.now(), elapsed: performance.now() }), 1000);
    return () => clearInterval(timer);
  }, []);
  if (rollup && rollup.chainTime !== null)
    return rollup.chainTime + Math.floor(Math.max(0, now.elapsed - rollup.observedAt) / 1000);
  return Math.floor(now.device / 1000);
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
export function useActions(wallet: SigningWallet, getToken: () => Promise<string | null>, base: Base | null, afterwards: () => void) {
  // Confirmation can precede the RPC snapshot containing the new total.
  const [expected, setExpected] = useState<{ owner: string; total: bigint } | null>(null);
  const syncingDeposit = expected !== null && expected.owner === wallet.address &&
    (base?.receipt?.depositedTotal ?? 0n) < expected.total;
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
    if (!wallet.address) throw new Error("Connect a wallet to continue.");
    return address(wallet.address);
  };
  const rollup = (label: string, build: (p: Awaited<ReturnType<typeof program>>) => Promise<Instruction> | Instruction) =>
    run(label, "Rollup", async () => sendRollup(wallet, [await build(await program())]));

  return {
    log,
    busy,
    syncingDeposit,
    /** One signature: opens the account if needed and deposits, both paid by the relayer. */
    deposit: (amount: bigint) =>
      run(base?.receipt ? "Deposit" : "Open account and deposit", "Solana", async () => {
        const signer = owner();
        if (!base || syncingDeposit) throw new Error("Waiting for the latest deposit receipt.");
        const result = await sendRelayed(wallet, await getToken(), async (payer) => {
          const p = await program();
          const deposit = await p.deposit({ owner: signer, amount });
          return base.receipt ? [deposit] : [await p.openAccount({ payer, owner: signer }), deposit];
        });
        setExpected({ owner: signer, total: (base.receipt?.depositedTotal ?? 0n) + amount });
        return result;
      }),
    buy: (slot: number, tier: number, notional: bigint, minCapBps: number) => rollup("Buy", (p) => p.buy({ owner: owner(), slot, tier, notional, minCapBps })),
    requestExit: (index: number, minOut: bigint) => rollup("Request exit", (p) => p.requestExit({ owner: owner(), index, minOut })),
    cancelExit: (index: number) => rollup("Cancel exit", (p) => p.cancelExit({ owner: owner(), index })),
    withdraw: (amount: bigint) => rollup("Withdraw", async (p) => {
      // The rollup debits immediately. Recheck the L1 destination before signing.
      const address = owner();
      if (!(await fetchBase(address)).payoutReady) throw new Error(`Restore your wallet’s ${TOKEN} account before withdrawing.`);
      return p.requestWithdrawal({ owner: address, amount });
    }),
    lpDeposit: (amount: bigint) => rollup("Add to the pool", (p) => p.lpDeposit({ owner: owner(), amount })),
    lpRequestRedeem: (shares: bigint) => rollup("Request redemption", (p) => p.lpRequestRedeem({ owner: owner(), shares })),
    lpRedeem: () => rollup("Redeem", (p) => p.lpRedeem({ owner: owner() })),
    /**
     * Two signatures: the rollup hands the empty account back to Solana,
     * then Solana closes it and returns its rent to the sponsor that paid
     * it. The relayer pays for the second step only when the rent comes
     * back to it, so an account someone else paid for is refused here,
     * before it leaves the rollup. A second press after the first step
     * landed sends only the second.
     */
    closeAccount: async () => {
      const receipt = base?.receipt;
      if (!wallet.address || !receipt) return false;
      const signer = address(wallet.address);
      const p = await program();
      // In local mode there is no rollup to leave: ReleaseAccount only checks that the account is empty.
      const release = async () => {
        if ((await relayer()) !== receipt.payer) throw new Error("This site’s sponsor did not pay the rent of this account, so it cannot close it.");
        return sendRollup(wallet, [await p.releaseAccount({ owner: signer })]);
      };
      if (!base.released && !(await run("Release account", "Rollup", release))) return false;
      return run("Close account", "Solana", async () => {
        // The rollup's commit reaches Solana a few seconds after it lands.
        for (let tries = 0; p.rollup && !(await fetchBase(signer)).released; tries += 1) {
          if (tries >= 45) throw new Error("Solana has not received the account from the rollup yet. Press Close account again in a minute.");
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        return sendRelayed(wallet, await getToken(), async () => [await p.closeAccount({ owner: signer, rentRecipient: receipt.payer })]);
      });
    },
  };
}
