"use client";

import { useState } from "react";
import Link from "next/link";

import { unpaid } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Shell, cashOf } from "@/components/ui.tsx";
import { BUFFER_CONFIG } from "@/features/buffer/config.ts";
import { exitFloor, parseUsd, pct, positionView, usd, type PositionView } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

const PHASE: Record<PositionView["phase"], string> = {
  open: "",
  fixing: "The settlement price is being sampled.",
  settling: "Expired. Settling into cash shortly.",
  returned: "The settlement price could not be sampled. Your full amount is being returned.",
};

export default function Positions() {
  const account = useAccount();
  const { data: rollup, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, refresh: refreshBase } = useBase(account.address);
  const now = useNow();
  const actions = useActions(account.signer, account.getToken, () => {
    refreshRollup();
    refreshBase();
  });
  const [withdraw, setWithdraw] = useState("");

  const cash = cashOf(rollup, base);
  const views = (rollup?.user?.positions ?? []).map((p, i) => positionView(p, i, rollup?.table ?? null, rollup?.board ?? null, now)).filter((v) => v !== null);
  const spread = base?.config?.exitSpreadBps ?? 0;
  const fee = base?.config?.withdrawFee ?? 0n;
  const pending = base?.receipt && rollup?.ticket ? unpaid(base.receipt, rollup.ticket) : 0n;
  const amount = parseUsd(withdraw);
  const canWithdraw = amount !== null && amount > 0n && cash !== null && amount + fee <= cash;

  return (
    <Shell cash={cash}>
      {!account.authenticated && (
        <Card>
          <p>Sign in to see your positions.</p>
        </Card>
      )}
      {account.authenticated && views.length === 0 && (
        <Card>
          <p>
            No open positions. <Link href="/">Buy one</Link>.
          </p>
        </Card>
      )}
      {views.map((view) => {
        const asset = BUFFER_CONFIG.assets.find((a) => a.index === view.asset);
        const floor = exitFloor(view, spread);
        return (
          <Card key={view.index}>
            <div className="row">
              <h2>
                {asset?.symbol ?? "Asset"} · ${usd(view.notional)}
              </h2>
              <span className="muted">{view.phase === "open" ? `${view.daysLeft.toFixed(1)} days left` : "expired"}</span>
            </div>
            <div className="row">
              <span className="muted">Worth now, about</span>
              <strong className="num">{view.value === null ? "..." : `$${usd(BigInt(Math.round(view.value)))}`}</strong>
            </div>
            <div className="bar" role="img" aria-label="Value between the least and the most this position can pay">
              {view.bar !== null && <i style={{ left: `calc(${(view.bar * 100).toFixed(1)}% - 0.1rem)` }} />}
            </div>
            <div className="row muted num">
              <span>least ${usd(view.floor)}</span>
              <span>
                -{pct(view.bufferBps)} buffer, +{pct(view.capBps)} cap{view.move !== null ? `, asset ${view.move >= 0 ? "+" : ""}${(view.move * 100).toFixed(1)}%` : ""}
              </span>
              <span>most ${usd(view.most)}</span>
            </div>
            {PHASE[view.phase] && <p className="muted">{PHASE[view.phase]}</p>}
            {view.phase === "open" && !view.exitRequested && (
              <button className="quiet" disabled={floor === null || actions.busy} onClick={() => floor !== null && void actions.requestExit(view.index, floor)}>
                {floor === null ? "Exit not available without a live price" : `Exit now for at least $${usd(floor)}`}
              </button>
            )}
            {view.exitRequested && (
              <div className="row">
                <span className="muted">Exit requested for at least ${usd(view.minOut)}. It fills within seconds if the pool agrees.</span>
                <button className="quiet" disabled={actions.busy} onClick={() => void actions.cancelExit(view.index)}>
                  Cancel
                </button>
              </div>
            )}
            <Attribution />
          </Card>
        );
      })}
      {account.authenticated && (
        <Card title="Cash">
          <div className="row">
            <span className="muted">Available</span>
            <strong className="num">${usd(cash ?? 0n)}</strong>
          </div>
          {pending > 0n && <p className="muted">${usd(pending)} is on its way to your wallet. Gains are paid after the next checkpoint, at most an hour.</p>}
          <label>
            Withdraw to your wallet{fee > 0n ? ` (fee $${usd(fee)})` : ""}
            <input inputMode="decimal" value={withdraw} onChange={(event) => setWithdraw(event.target.value)} placeholder="0.00" />
          </label>
          <button disabled={!canWithdraw || actions.busy} onClick={() => amount !== null && void actions.withdraw(amount)}>
            Withdraw
          </button>
          <ActivityLog log={actions.log} />
        </Card>
      )}
    </Shell>
  );
}
