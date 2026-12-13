"use client";

import { PracticeAccount } from "@/components/practice.tsx";
import { useState } from "react";
import Link from "next/link";

import { CONSTANTS, unpaid } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Choice, Shell, cashOf } from "@/components/ui.tsx";
import { BUFFER_CONFIG, configured, explorerTx } from "@/features/buffer/config.ts";
import { exitFloor, parseUsd, pct, positionView, usd, type PositionView } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

const PHASE: Record<PositionView["phase"], string> = {
  open: "",
  fixing: "The settlement price is being sampled.",
  settling: "Expired. Settlement is pending. If too few prices were sampled, the program can return your principal after 24 hours.",
  returned: "The settlement price could not be sampled. Your full amount is being returned.",
};

export default function Positions() {
  if (!configured()) return <PracticeAccount />;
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
  const [transfer, setTransfer] = useState("");
  const [direction, setDirection] = useState<"deposit" | "withdraw">("deposit");
  const [grant, setGrant] = useState({ pending: false, error: "", signature: "" });
  const deposit = direction === "deposit";

  async function faucet() {
    if (!account.address || grant.pending) return;
    setGrant({ pending: true, error: "", signature: "" });
    try {
      const response = await fetch("/api/faucet", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner: account.address }),
      });
      const { signature, error } = await response.json();
      if (!response.ok || !signature) throw Error(error || "Faucet unavailable.");
      setGrant({ pending: false, error: "", signature });
      refreshBase();
    } catch (error) {
      setGrant({ pending: false, error: error instanceof Error ? error.message : "Faucet unavailable.", signature: "" });
    }
  }

  const cash = cashOf(rollup, base);
  const views = (rollup?.user?.positions ?? []).map((p, i) => positionView(p, i, rollup?.table ?? null, rollup?.board ?? null, now)).filter((v) => v !== null);
  const spread = base?.config?.exitSpreadBps ?? 0;
  const fee = base?.config?.withdrawFee ?? 0n;
  const pending = base?.receipt && rollup?.ticket ? unpaid(base.receipt, rollup.ticket) : 0n;
  const amount = parseUsd(transfer);
  const missingDestination = !!account.address && !!base?.receipt && !base.payoutReady;
  const paused = !!(base?.config && base.config.pause & (deposit ? CONSTANTS.PAUSE_DEPOSITS : CONSTANTS.PAUSE_WITHDRAWALS));
  const current = !!account.address && !!base?.config && !baseError && !rollupError;
  const valid = current && !paused && base?.payoutReady && amount !== null && amount > 0n &&
    (deposit ? amount <= base.usdc : cash !== null && amount + fee <= cash);

  return (
    <Shell cash={cash}>
      <div className="intro"><h1>Your positions</h1><p>Review payouts and transfer USDC between your wallet and Buffer.</p></div>
      <div className="desk"><div className="stack">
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
              <span className="muted">{view.phase === "open" ? `${view.daysLeft.toFixed(1)} days left` : view.phase === "fixing" ? "Fixing in progress" : "Expired"}</span>
            </div>
            <div className="row">
              <span className="muted">Worth now, about</span>
              <strong className="num">{view.value === null ? "Unavailable" : `$${usd(BigInt(Math.round(view.value)))}`}</strong>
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
              <button className="quiet" disabled={!current || floor === null || actions.busy} onClick={() => floor !== null && void actions.requestExit(view.index, floor)}>
                {floor === null ? "Exit not available without a live price" : `Exit now for at least $${usd(floor)}`}
              </button>
            )}
            {view.phase === "open" && view.exitRequested && (
              <div className="row">
                <span className="muted">Exit requested for at least ${usd(view.minOut)}. The request can fill until the fixing window starts.</span>
                <button className="quiet" disabled={!current || actions.busy} onClick={() => void actions.cancelExit(view.index)}>
                  Cancel
                </button>
              </div>
            )}
            <Attribution />
          </Card>
        );
      })}
      </div>
      {account.authenticated && (
        <Card title="Cash">
          <div className="row">
            <span className="muted">Available</span>
            <strong className="num">${usd(cash ?? 0n)}</strong>
          </div>
          <div className="row"><span className="muted">Wallet</span><strong>{base ? "$" + usd(base.usdc) : "Checking…"}</strong></div>
          <Choice label="Transfer direction" value={direction} onChange={setDirection} options={[{value:"deposit",label:"Deposit"},{value:"withdraw",label:"Withdraw"}]} />
          {baseError || rollupError ? (
            <p role="alert">Waiting for a current account balance. Transfers are unavailable until the connection recovers.</p>
          ) : missingDestination ? (
            <p role="alert">
              Your wallet’s USDC account is missing or unavailable. Restore it before withdrawing.
              {pending > 0n && ` $${usd(pending)} is still pending. The keeper can retry payment once the account can receive USDC.`}
            </p>
          ) : pending > 0n && <p className="muted">${usd(pending)} is on its way to your wallet. Gains and repeat withdrawals can wait for the next checkpoint, which the keeper aims to run within an hour.</p>}
          {actions.syncingDeposit && <p role="status">Deposit confirmed. Waiting for the updated balance.</p>}
          {paused && <p role="alert">{deposit ? "Deposits" : "Withdrawals"} are paused.</p>}
          <label>
            {deposit ? "Deposit from wallet" : "Withdraw to wallet"} in USDC{!deposit && fee > 0n ? ` (fee $${usd(fee)})` : ""}
            <input inputMode="decimal" value={transfer} onChange={event => setTransfer(event.target.value)} placeholder="0.00" />
          </label>
          {transfer && !valid && current && !paused && <p role="alert">Enter a positive amount within your balance, including any fee.</p>}
          <button disabled={!valid || actions.busy || actions.syncingDeposit || grant.pending} onClick={async () => {
            if (amount && await (deposit ? actions.deposit(amount) : actions.withdraw(amount))) setTransfer("");
          }}>{deposit ? base?.receipt ? "Deposit USDC" : "Open account and deposit" : "Withdraw USDC"}</button>
          {process.env.NEXT_PUBLIC_CLUSTER === "devnet" && process.env.NEXT_PUBLIC_ENABLE_FAUCET === "1" && deposit && (
            <>
              <button className="quiet" disabled={!account.address || !base || !!baseError || base.usdc >= 1_000_000_000n || grant.pending || actions.busy || actions.syncingDeposit}
                onClick={faucet}>{grant.pending ? "Requesting…" : "Get 1,000 test USDC"}</button>
              {grant.error && <span role="alert">{grant.error}</span>}
              {grant.signature && <a href={explorerTx(grant.signature, false)} target="_blank" rel="noreferrer">View faucet transaction</a>}
            </>
          )}
          <ActivityLog log={actions.log} />
        </Card>
      )}
      </div>
    </Shell>
  );
}
