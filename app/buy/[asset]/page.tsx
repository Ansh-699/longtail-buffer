"use client";

import { use, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import { CONSTANTS } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Choice, Shell, Sparkline, cashOf } from "@/components/ui.tsx";
import { assetBySymbol } from "@/features/buffer/config.ts";
import { DAY, buyable, listingFor, minCap, offer, outcomes, parseUsd, payoffCurve, pct, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

const TERMS = [7, 30] as const;

/** The payoff at expiry against simply holding the asset, with today's price marked. */
function PayoffDiagram({ bufferBps, capBps }: { bufferBps: number; capBps: number }) {
  const curve = payoffCurve(bufferBps, capBps);
  const [x0, x1] = [curve[0][0], curve[curve.length - 1][0]];
  const [y0, y1] = [0.55, Math.max(1.45, x1)];
  const x = (q: number) => 20 + ((q - x0) / (x1 - x0)) * 270;
  const y = (v: number) => 130 - ((v - y0) / (y1 - y0)) * 115;
  const points = curve.map(([q, v]) => `${x(q).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg className="payoff" viewBox="0 0 300 150" role="img" aria-label={`What you get back at expiry: nothing lost down to ${pct(-bufferBps)}, gains up to ${pct(capBps)}`}>
      <line className="axis" x1="20" y1={y(1)} x2="290" y2={y(1)} />
      <polyline className="asset" points={`${x(x0)},${y(x0)} ${x(x1)},${y(x1)}`} />
      <polyline className="line" points={points} />
      <circle className="now" cx={x(1)} cy={y(1)} r="3" />
      <text x={x(1) + 5} y={y(1) + 12}>
        today
      </text>
      <text x={x(1 - bufferBps / 1e4)} y={y(1) - 6} textAnchor="middle">
        -{pct(bufferBps)}
      </text>
      <text x={x(1 + capBps / 1e4)} y={y(1 + capBps / 1e4) - 6} textAnchor="middle">
        +{pct(capBps)}
      </text>
      <text x="290" y="146" textAnchor="end">
        dashed: holding the asset
      </text>
    </svg>
  );
}

export default function Buy({ params }: { params: Promise<{ asset: string }> }) {
  const asset = assetBySymbol(use(params).asset);
  const account = useAccount();
  const { data: rollup, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, refresh: refreshBase } = useBase(account.address);
  const now = useNow();
  const actions = useActions(account.signer, account.getToken, () => {
    refreshRollup();
    refreshBase();
  });
  const [term, setTerm] = useState<number>(30);
  const [tier, setTier] = useState(1);
  const [amount, setAmount] = useState("100");
  const [chart, setChart] = useState<[number, number][]>([]);

  useEffect(() => {
    if (!asset) return;
    let alive = true;
    fetch(`/api/chart/${asset.symbol}`)
      .then((response) => (response.ok ? response.json() : { points: [] }))
      .then((body: { points?: [number, number][] }) => alive && setChart(body.points ?? []))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [asset]);

  const listings = useMemo(() => (asset ? buyable(rollup?.table ?? null, rollup?.board ?? null, asset.index, now) : []), [asset, rollup, now]);
  if (!asset) {
    return (
      <Shell>
        <Card>
          <p>
            That asset is not listed. <Link href="/">Back to the list</Link>.
          </p>
        </Card>
      </Shell>
    );
  }

  const listing = listingFor(listings, term);
  const quoted = offer(listing, rollup?.board ?? null, tier, now);
  const price = rollup?.board?.assets[asset.index];
  const notional = parseUsd(amount);
  const cash = cashOf(rollup, base);
  const wallet = base?.usdc ?? 0n;
  const hasAccount = Boolean(base?.receipt);
  const bufferBps = CONSTANTS.BUFFER_TIERS[tier];

  let blocked: string | null = null;
  if (!account.authenticated) blocked = "Sign in to buy.";
  else if (!quoted.ok) blocked = quoted.reason;
  else if (notional === null) blocked = "Enter an amount in dollars.";
  else if (notional < CONSTANTS.MIN_NOTIONAL) blocked = "The smallest position is 20 USDC.";
  else if (cash === null || cash < notional) blocked = `You have $${usd(cash ?? 0n)} to spend. Deposit USDC first.`;
  const short = notional !== null && cash !== null && notional > cash ? notional - cash : 0n;

  return (
    <Shell cash={cash}>
      <Card>
        <div className="row">
          <h1>{asset.name}</h1>
          <strong className="num" style={{ fontSize: "1.4rem" }}>
            {price && price.price > 0n ? `$${usd(price.price)}` : "..."}
          </strong>
        </div>
        <Sparkline points={chart} />
        <Attribution />
        <Choice
          label="Term"
          value={term}
          onChange={setTerm}
          options={TERMS.map((days) => ({ value: days, label: `${days} days`, disabled: !listingFor(listings, days) }))}
        />
        <Choice label="Buffer" value={tier} onChange={setTier} options={CONSTANTS.BUFFER_TIERS.map((bps, i) => ({ value: i, label: `${pct(bps)} buffer` }))} />
        <div className="promise" aria-live="polite">
          <div>
            <span className="muted">Protected to</span>
            <strong className="num">-{pct(bufferBps)}</strong>
          </div>
          <div>
            <span className="muted">Capped at</span>
            <strong className="num">{quoted.ok ? `+${pct(quoted.capBps)}` : "..."}</strong>
          </div>
        </div>
        {!quoted.ok && <p className="muted">{quoted.reason}</p>}
        <label>
          Amount in USDC
          <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={notional === null} />
        </label>
        {quoted.ok && (
          <>
            <PayoffDiagram bufferBps={quoted.bufferBps} capBps={quoted.capBps} />
            {notional !== null && notional > 0n && (
              <ul className="outcomes">
                {outcomes(notional, quoted.bufferBps, quoted.capBps).map((outcome) => (
                  <li key={outcome.label}>
                    <span>{outcome.label}</span>
                    <span className="num">you get ${usd(outcome.payout)}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="muted" style={{ margin: 0 }}>
              Settles in cash at 16:00 UTC in {Math.round((quoted.expiry - now) / DAY)} days, at the average price over the last 30 minutes. Below the
              buffer you take the loss beyond it.
            </p>
          </>
        )}
        <button
          className="big"
          disabled={blocked !== null || actions.busy}
          onClick={() => quoted.ok && notional !== null && void actions.buy(quoted.slot, tier, notional, minCap(quoted.capBps))}
        >
          {actions.busy ? "Working..." : `Buy ${asset.symbol}`}
        </button>
        {blocked && <p className="muted">{blocked}</p>}
        {account.authenticated && short > 0n && wallet >= short && (
          <button className="quiet" disabled={actions.busy} onClick={() => void actions.deposit(short, hasAccount)}>
            Deposit ${usd(short)} from your wallet (one signature, no network fee)
          </button>
        )}
        {account.authenticated && short > 0n && wallet < short && (
          <p className="muted">
            Your wallet holds ${usd(wallet)} USDC. Send USDC on Solana to <span className="num">{account.address}</span> and it can be deposited here.
          </p>
        )}
        <ActivityLog log={actions.log} />
      </Card>
    </Shell>
  );
}
