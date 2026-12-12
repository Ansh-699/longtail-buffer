"use client";

import { use, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import { CONSTANTS, type AssetInfo } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Choice, Shell, Sparkline, cashOf } from "@/components/ui.tsx";
import { assetBySymbol, configured } from "@/features/buffer/config.ts";
import { DAY, buyable, capacity, depositNeeded, freshPrice, listingFor, minCap, offer, outcomes, parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

import { Coin } from "@/components/coin.tsx";
import { PayoffDiagram, Scenario } from "@/components/payoff.tsx";
import { usePractice } from "@/components/practice-provider.tsx";
import { sampleTerms } from "@/features/buffer/practice.ts";

const TERMS = [7, 30] as const;

export default function Buy({ params }: { params: Promise<{ asset: string }> }) {
  const asset = assetBySymbol(use(params).asset);
  const account = useAccount();
  const { data: rollup, error: rollupError, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, error: baseError, refresh: refreshBase } = useBase(account.address);
  const now = useNow();
  const actions = useActions(account.signer, account.getToken, () => {
    refreshRollup();
    refreshBase();
  });
  const [term, setTerm] = useState<number>(30);
  const [tier, setTier] = useState(asset?.symbol === "BTC" ? 0 : 1);
  const [amount, setAmount] = useState("100");
  const [chart, setChart] = useState<[number, number][]>([]);

  useEffect(() => {
    if (!asset || !configured()) return;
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

  if (!configured()) return <Practice key={asset.symbol} symbol={asset.symbol} />;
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
  else if (baseError || rollupError || !base?.config || !rollup?.pool || !account.address) blocked = "Waiting for current network balances and limits.";
  else if (base.config.pause & CONSTANTS.PAUSE_TRADING) blocked = "Buying is paused.";
  else if (!quoted.ok) blocked = quoted.reason;
  else if (notional === null) blocked = "Enter an amount in dollars.";
  else if (notional < CONSTANTS.MIN_NOTIONAL) blocked = "The smallest position is 20 USDC.";
  else if (rollup.user?.positions.every(p => p.state !== CONSTANTS.POSITION_EMPTY)) blocked = "All eight position slots are in use.";
  else if (listing) {
    blocked = capacity(notional, quoted.capBps, listing.series, rollup.pool, base.config);
    if (!blocked && (cash === null || cash < notional)) blocked = `You have $${usd(cash ?? 0n)} to spend. Deposit USDC first.`;
  }
  const short = base?.config && !(base.config.pause & CONSTANTS.PAUSE_DEPOSITS) && account.address && !baseError && !rollupError ? depositNeeded(notional, cash, hasAccount) : 0n;

  return (
    <Shell cash={cash}>
      <Card>
        <div className="row">
          <h1>{asset.name}</h1>
          <strong className="num" style={{ fontSize: "1.4rem" }}>
            {freshPrice(price, now) ? `$${usd(price.price)}` : "..."}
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
        <Choice label="Buffer" value={tier} onChange={setTier} options={CONSTANTS.BUFFER_TIERS.map((bps, i) => ({ value: i, label: `${pct(bps)} buffer`, disabled: !listing?.quote?.capBps[i] }))} />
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
              buffer you take the loss beyond it. Minimum cap accepted on purchase is {pct(minCap(quoted.capBps))}.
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
            Wallet balance is ${usd(wallet)} USDC. Use only the configured token on this cluster. Wallet <span className="num">{account.address}</span>.
          </p>
        )}
        <ActivityLog log={actions.log} />
      </Card>
    </Shell>
  );
}

function Practice({ symbol }: { symbol: AssetInfo["symbol"] }) {
  const { state, act, ready } = usePractice()!;
  const [text, setText] = useState("100");
  const [move, setMove] = useState(-20);
  const [id, setId] = useState<number | null>(null);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const existing = Number(new URLSearchParams(location.search).get("position"));
    if (existing) setId(existing);
  }, []);
  const p = state.open.find(item => item.id === id && item.symbol === symbol);
  const {buffer, cap} = sampleTerms[symbol];
  const amount = p?.amount ?? parseUsd(text);
  const valid = amount !== null && amount >= CONSTANTS.MIN_NOTIONAL;
  const full = !p && !settled && state.open.length >= CONSTANTS.MAX_POSITIONS;
  const insufficient = !p && !settled && valid && amount > state.cash;
  function select(value: number | null) {
    setId(value);
    window.history.replaceState(null, "", location.pathname + (value ? "?position=" + value : ""));
  }
  function submit() {
    if (!valid) return;
    if (settled) {
      setSettled(false);
      setText("100");
      setMove(-20);
    } else if (p) {
      if (act({kind:"settle", id:p.id, move})) {
        setText((p.amount / 1_000_000n).toString() + "." + (p.amount % 1_000_000n).toString().padStart(6, "0"));
        setSettled(true);
        select(null);
      }
    } else if (act({kind:"buy", symbol, amount})) select(state.next);
  }
  return <Shell>
    <div className="intro"><Link href="/">Choose a different asset</Link>
      <h1>{symbol === "SOL" ? "Solana" : "Bitcoin"} buffer</h1>
      <p>Keep gains up to {pct(cap)}. At expiry, you take any losses beyond the first {pct(buffer)}.</p>
    </div>
    <div className="desk">
      <section className="surface">
        <h2>Payoff at expiry</h2>
        <Scenario symbol={symbol} buffer={buffer} cap={cap} amount={valid ? amount : 0n} move={move} change={setMove} settled={settled}/>
        <p className="muted">Choose a price change to compare with buying {symbol} directly.</p>
      </section>
      <Card>
        <div className="asset"><Coin symbol={symbol}/><h2>{symbol}<small>30 days</small></h2><span className="pill">{settled ? "Settled" : p ? "Open" : "Example quote"}</span></div>
        <div className="pair terms">
          <div>Loss buffer<strong>{pct(buffer)}</strong></div>
          <div>Gain cap<strong>+{pct(cap)}</strong></div>
        </div>
        <label>Amount in test USDC
          <input inputMode="decimal" value={p ? (Number(p.amount) / 1e6).toString() : text} disabled={!!p || settled} aria-invalid={!valid} onChange={e => setText(e.target.value)}/>
        </label>
        {!valid && <span role="alert">Enter at least 20 test USDC with up to six decimal places.</span>}
        {full && <p role="alert">All eight slots are in use. <Link href="/positions">Close a position</Link> before opening another.</p>}
        {insufficient && <p role="alert">Not enough cash. <Link href="/positions">Deposit practice funds</Link>.</p>}
        {id && ready && !p && <p role="alert">This position is no longer available. <Link href="/positions">Review activity</Link>.</p>}
        {valid && <ul className="outcomes">{outcomes(amount,buffer,cap).map(o => <li key={o.label}>{o.label}<strong>${usd(o.payout)}</strong></li>)}</ul>}
        <button className="big" disabled={!ready || !valid || full || insufficient || (!!id && !p)} onClick={submit}>
          {settled ? "Try another amount" : p ? "Settle at this price" : "Open sample position"}
        </button>
        <Link href="/positions">{p ? "Manage position or exit early" : "View positions and cash"}</Link>
      </Card>
    </div>
  </Shell>;
}
