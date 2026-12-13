"use client";

import { PracticeAccount } from "@/components/practice.tsx";
import { configured } from "@/features/buffer/config.ts";
import { useState } from "react";

import { CONSTANTS, poolNav } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Shell, cashOf } from "@/components/ui.tsx";
import { freshPoolMark, parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

function duration(seconds: number) {
  if (seconds % 3600 === 0 && seconds) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  if (seconds % 60 === 0 && seconds) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

export default function Earn() {
  if (!configured()) return <PracticeAccount earn />;
  return <Live />;
}

function Live() {
  const account = useAccount();
  const { data: rollup, error: rollupError, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, error: baseError, refresh: refreshBase } = useBase(account.address);
  const now = useNow(rollup);
  const actions = useActions(account.signer, account.getToken, base, () => {
    refreshRollup();
    refreshBase();
  });
  const [deposit, setDeposit] = useState("");

  const [percent, setPercent] = useState(100);
  const paused = !!(base?.config && base.config.pause & CONSTANTS.PAUSE_TRADING);
  const current = !!account.address && !rollupError && !baseError && !!base?.config;
  const cash = cashOf(rollup, base);
  const pool = rollup?.pool ?? null;
  const board = rollup?.board;
  const nav = pool && board && !rollupError && freshPoolMark(pool, board, now) ? poolNav(pool, board) : null;
  const user = rollup?.user ?? null;
  const mine = nav && user && pool?.shares ? user.lpShares * nav.nav / pool.shares : null;
  const shares = user ? user.lpShares * BigInt(percent) / 100n : 0n;
  const redemption = user && pool?.shares && nav ? user.lpRedeemShares * nav.nav / pool.shares : null;
  const liquid = redemption !== null && pool && base?.config && pool.cash >= redemption &&
    (pool.cash - redemption + pool.locked) * BigInt(base.config.utilMaxBps) >= pool.locked * 10_000n;
  const delay = base?.config?.redeemDelayS ?? 0;
  const asked = user && user.lpRedeemShares > 0n ? Number(user.lpRedeemAt) + delay : null;
  // A request lapses REDEEM_WINDOW after it is ready; then it is as if none was made.
  const chainTime = rollup?.chainTime ?? null;
  const lapsed = asked !== null && chainTime !== null && chainTime >= asked + CONSTANTS.REDEEM_WINDOW;
  const redeemAt = lapsed ? null : asked;
  const amount = parseUsd(deposit);
  // Match shares_for in pool.rs before the owner signs.
  const first = pool?.shares === 0n;
  const noShares = amount !== null && amount > 0n && pool && nav &&
    (first ? amount <= CONSTANTS.DEAD_SHARES : nav.nav === 0n || amount * pool.shares < nav.nav);

  return (
    <Shell cash={cash}>
      <div className="intro">
        <h1>Back the buffers</h1>
        <p className="lede">
          The pool is the other side of every position. It keeps what buyers give up above their cap and pays what they are protected from. This preview simulates a hedge. The pool remains exposed to losses.
        </p>
      </div>
      <div className="desk">
      <Card title="The pool">
        {paused && <p role="alert">Pool deposits and redemptions are paused.</p>}
        {(baseError || rollupError) && <p role="alert">Waiting for current balances and limits.</p>}
        {pool && !nav && <p role="status">Waiting for a current pool valuation. Deposits and redemptions will resume when it updates.</p>}
        <div className="row">
          <span className="muted">Value</span>
          <strong className="num">{nav ? `$${usd(nav.nav)}` : "Unavailable"}</strong>
        </div>
        <div className="row">
          <span className="muted">Set aside for open positions</span>
          <span className="num">{pool && nav ? `$${usd(pool.locked)} (${pct(nav.utilisationBps)} of capital)` : "Unavailable"}</span>
        </div>
        <div className="row">
          <span className="muted">Limit on what may be set aside</span>
          <span className="num">{base?.config ? pct(base.config.utilMaxBps) : "Unavailable"}</span>
        </div>
        <div className="row">
          <span className="muted">Your share</span>
          <strong className="num">{mine === null ? "Unavailable" : `$${usd(mine)}`}</strong>
        </div>
        <Attribution />
      </Card>
      {account.authenticated && (
        <Card title="Add or take out">
          <label>
            Add from your cash (${usd(cash ?? 0n)} available)
            <input inputMode="decimal" value={deposit} onChange={(event) => setDeposit(event.target.value)} placeholder="0.00" />
          </label>
          {first && <p className="muted">The first deposit leaves ${usd(CONSTANTS.DEAD_SHARES)} in the pool permanently. Only the remainder earns shares.</p>}
          {noShares && <p role="alert">This deposit would receive no shares.</p>}
          <button disabled={!current || paused || !nav || !!noShares || amount === null || amount <= 0n || cash === null || amount > cash || actions.busy} onClick={() => amount !== null && void actions.lpDeposit(amount)}>
            Add to the pool
          </button>
          {lapsed && <p className="muted">Your last request lapsed: it was not completed within a day of being ready.</p>}
          {user && user.lpShares > 0n && redeemAt === null && (
            <>
              <label>Shares to redeem · {percent}%
                <input type="range" min="1" max="100" value={percent} onChange={e => setPercent(e.target.valueAsNumber)} />
              </label>
              <button className="quiet" disabled={!current || paused || !nav || shares === 0n || actions.busy} onClick={() => void actions.lpRequestRedeem(shares)}>
                Request redemption{nav && pool?.shares ? " · about $" + usd(shares * nav.nav / pool.shares) : ""}
              </button>
            </>
          )}
          {redeemAt !== null && chainTime === null && <p role="status">Waiting for the network clock to check your request.</p>}
          {redeemAt !== null && chainTime !== null && chainTime < redeemAt && <p className="muted">You can redeem in {duration(redeemAt - chainTime)}.</p>}
          {redeemAt !== null && chainTime !== null && chainTime >= redeemAt && (
            <button className="quiet" disabled={!current || paused || !liquid || actions.busy} onClick={() => void actions.lpRedeem()}>
              {liquid ? "Redeem $" + usd(redemption) : "Waiting for available capital"}
            </button>
          )}
          <p className="muted">
            {base?.config && (delay ? `Redemptions open ${duration(delay)} after your request. ` : "Redemptions open immediately. ")}
            You have one day to redeem from the pool’s available cash. If the request expires, you can submit another.
          </p>
          <Attribution />
          <ActivityLog log={actions.log} />
        </Card>
      )}
      </div>
      <Card title="What a provider is exposed to" wide>
        <div className="prose" style={{ maxWidth: "none" }}>
          <p>
            A backtest on CoinGecko daily closes from 2021 to November 2026, one 30 day position opened every day, found that an unhedged pool loses money in a
            rising market: on average 1% to 3% of each position. Hedged once a day with a perpetual, the pool kept about 0.3% per position on the two cases
            offered here (SOL with a 10% buffer, bitcoin with a 5% buffer).
          </p>
          <p>
            The edge is thin and the tail is not: the worst single hedged position lost 32% of its size on SOL and 9% on bitcoin, on days when the price gapped
            past the hedge. Position sizes per asset are limited so that a repeat of that day costs the pool about a tenth of its value.
          </p>
          <p>
            In this preview the hedge is simulated. Nothing is traded and no hedge result reaches the pool, so the pool here is the unhedged one. Treat it as a
            demonstration, not a place for savings.
          </p>
        </div>
      </Card>
    </Shell>
  );
}
