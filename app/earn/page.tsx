"use client";

import { useState } from "react";

import { CONSTANTS, poolNav } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Shell, cashOf } from "@/components/ui.tsx";
import { parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Earn() {
  const account = useAccount();
  const { data: rollup, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, refresh: refreshBase } = useBase(account.address);
  const now = useNow();
  const actions = useActions(account.signer, account.getToken, () => {
    refreshRollup();
    refreshBase();
  });
  const [deposit, setDeposit] = useState("");

  const cash = cashOf(rollup, base);
  const pool = rollup?.pool ?? null;
  const nav = pool && rollup?.board ? poolNav(pool, rollup.board) : null;
  const user = rollup?.user ?? null;
  const mine = nav && user ? (user.lpShares * nav.sharePrice) / 1_000_000n : 0n;
  const delay = base?.config?.redeemDelayS ?? 0;
  const asked = user && user.lpRedeemShares > 0n ? Number(user.lpRedeemAt) + delay : null;
  // A request lapses REDEEM_WINDOW after it is ready; then it is as if none was made.
  const lapsed = asked !== null && now >= asked + CONSTANTS.REDEEM_WINDOW;
  const redeemAt = lapsed ? null : asked;
  const amount = parseUsd(deposit);

  return (
    <Shell cash={cash}>
      <div className="prose">
        <h1>Back the buffers</h1>
        <p className="lede">
          The pool is the other side of every position. It keeps what buyers give up above their cap and pays what they are protected from. It only works
          hedged, and the hedge is run by the operator off chain.
        </p>
      </div>
      <Card title="The pool">
        <div className="row">
          <span className="muted">Value</span>
          <strong className="num">{nav ? `$${usd(nav.nav)}` : "..."}</strong>
        </div>
        <div className="row">
          <span className="muted">Set aside for open positions</span>
          <span className="num">{pool ? `$${usd(pool.locked)} (${pct(nav?.utilisationBps ?? 0)} of capital)` : "..."}</span>
        </div>
        <div className="row">
          <span className="muted">Limit on what may be set aside</span>
          <span className="num">{base?.config ? pct(base.config.utilMaxBps) : "..."}</span>
        </div>
        <div className="row">
          <span className="muted">Your share</span>
          <strong className="num">${usd(mine)}</strong>
        </div>
        <Attribution />
      </Card>
      {account.authenticated && (
        <Card title="Add or take out">
          <label>
            Add from your cash (${usd(cash ?? 0n)} available)
            <input inputMode="decimal" value={deposit} onChange={(event) => setDeposit(event.target.value)} placeholder="0.00" />
          </label>
          <button disabled={amount === null || amount <= 0n || cash === null || amount > cash || actions.busy} onClick={() => amount !== null && void actions.lpDeposit(amount)}>
            Add to the pool
          </button>
          {lapsed && <p className="muted">Your last request lapsed: it was not completed within a day of being ready.</p>}
          {user && user.lpShares > 0n && redeemAt === null && (
            <button className="quiet" disabled={actions.busy} onClick={() => void actions.lpRequestRedeem(user.lpShares)}>
              Ask to take everything out
            </button>
          )}
          {redeemAt !== null && now < redeemAt && <p className="muted">Redemption requested. It can be completed in {Math.ceil((redeemAt - now) / 60)} minutes.</p>}
          {redeemAt !== null && now >= redeemAt && (
            <button className="quiet" disabled={actions.busy} onClick={() => void actions.lpRedeem()}>
              Complete the redemption
            </button>
          )}
          <p className="muted">
            Taking money out has a delay of {Math.round(delay / 3600)} hours after you ask, then can be completed for a day, after which the request lapses and
            you ask again. It is paid from the pool&apos;s free cash only, and waits while too much of the pool is set aside for open positions.
          </p>
          <ActivityLog log={actions.log} />
        </Card>
      )}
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
