"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";

import { CONSTANTS, payoffAtoms } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { ActivityLog, Attribution, Card, Shell, Sparkline, cashOf, utc } from "@/components/ui.tsx";
import { assetBySymbol, configured } from "@/features/buffer/config.ts";
import { buyable, capacity, depositNeeded, freshPrice, listingFor, minCap, offer, outcomes, parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

import { Coin } from "@/components/coin.tsx";
import { Scenario } from "@/components/payoff.tsx";
import { usePractice } from "@/components/practice-provider.tsx";
import { buffers, practiceAssets, sizeForLoss, swings, terms, valuation, type Example, type PracticeAsset } from "@/features/buffer/practice.ts";

export default function Buy({ params }: { params: Promise<{ asset: string }> }) {
  const symbol = use(params).asset.toUpperCase();
  const asset = assetBySymbol(symbol);
  const account = useAccount();
  const { data: rollup, error: rollupError, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, error: baseError, refresh: refreshBase } = useBase(account.address);
  const now = useNow(rollup);
  const actions = useActions(account.signer, account.getToken, base, () => {
    refreshRollup();
    refreshBase();
  });
  const [move, setMove] = useState(-20);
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

  if (!configured()) {
    const trial = practiceAssets.find(item => item.symbol === symbol);
    if (trial) return <Practice key={trial.symbol} asset={trial} />;
  }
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

  const listing = listingFor(buyable(rollup?.table ?? null, rollup?.board ?? null, asset.index, now), 30);
  const tier = CONSTANTS.BUFFER_TIERS.indexOf(buffers[asset.symbol]);
  const quoted = offer(listing, rollupError ? null : rollup?.board ?? null, tier, now);
  const price = rollup?.board?.assets[asset.index];
  const notional = parseUsd(amount);
  const cash = cashOf(rollup, base);
  const wallet = base?.usdc ?? 0n;
  const hasAccount = Boolean(base?.receipt);
  const bufferBps = CONSTANTS.BUFFER_TIERS[tier];

  let blocked: string | null = null;
  let short = 0n;
  if (!account.authenticated) blocked = "Sign in to buy.";
  else if (baseError || rollupError || !base?.config || !rollup?.pool || !account.address) blocked = "Waiting for current network balances and limits.";
  else if (actions.syncingDeposit) blocked = "Deposit confirmed. Waiting for the updated balance.";
  else if (hasAccount && cash === null) blocked = "Waiting for your rollup account.";
  else if (base.config.pause & CONSTANTS.PAUSE_TRADING) blocked = "Buying is paused.";
  else if (!quoted.ok) blocked = quoted.reason;
  else if (notional === null) blocked = "Enter an amount in dollars.";
  else if (notional < CONSTANTS.MIN_NOTIONAL) blocked = "The smallest position is 20 USDC.";
  else if (rollup.user?.positions.every(p => p.state !== CONSTANTS.POSITION_EMPTY)) blocked = "All eight position slots are in use.";
  else if (listing) {
    blocked = capacity(notional, quoted.capBps, listing.series, rollup.pool, base.config);
    if (!blocked && (cash === null || cash < notional)) {
      if (base.config.pause & CONSTANTS.PAUSE_DEPOSITS) blocked = "Deposits are paused.";
      else {
        blocked = `You have $${usd(cash ?? 0n)} to spend. Deposit USDC first.`;
        short = depositNeeded(notional, cash, hasAccount);
      }
    }
  }

  return (
    <Shell cash={cash}>
      <div className="intro"><Link href="/">Choose a different asset</Link>
        <h1 className="asset"><Coin symbol={asset.symbol}/>{asset.name} buffer</h1>
        <p>30 days · {pct(bufferBps)} loss buffer. Your gain cap is set at purchase.</p>
      </div>
      <div className="desk">
      <Card title="Payoff at expiry" wide>
        {quoted.ok ? <Scenario symbol={asset.symbol} buffer={quoted.bufferBps} cap={quoted.capBps}
          amount={notional ?? 0n} move={move} change={setMove} /> : <p role="status" className="empty">{quoted.reason}</p>}
        <Attribution />
      </Card>
      <Card>
        <div className="asset">
          <Coin symbol={asset.symbol}/><h2>{asset.symbol}<small>30 days</small></h2>
          <strong className="num" style={{ marginLeft:"auto", fontSize: "1.25rem" }}>
            {freshPrice(price, now) ? `$${usd(price.price)}` : "—"}
          </strong>
        </div>
        {chart.length > 1 && <Sparkline points={chart} />}
        <Attribution />
        <div className="promise" aria-live="polite">
          <div>
            <span className="muted">Protected to</span>
            <strong className="num">-{pct(bufferBps)}</strong>
          </div>
          <div>
            <span className="muted">Capped at</span>
            <strong className="num">{quoted.ok ? `+${pct(quoted.capBps)}` : "—"}</strong>
          </div>
        </div>
        {!quoted.ok && <p className="muted">{quoted.reason}</p>}
        <label>
          Amount in USDC
          <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={notional === null} />
        </label>
        {quoted.ok && (
          <>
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
              Expires <time dateTime={new Date(quoted.expiry * 1000).toISOString()}>{new Date(quoted.expiry * 1000).toLocaleString("en-GB", {
                timeZone: "UTC", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
              })} UTC</time>. The average price over the last 30 minutes determines your payout.
              You bear losses beyond the buffer. Minimum gain cap at purchase is {pct(minCap(quoted.capBps))}.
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
          <button className="quiet" disabled={actions.busy} onClick={() => void actions.deposit(short)}>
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
      </div>
    </Shell>
  );
}

const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function Practice({ asset: {symbol, name} }: { asset: PracticeAsset }) {
  const { state, act, ready, market, loading } = usePractice()!;
  const [text, setText] = useState("100");
  const [move, setMove] = useState(-20);
  const [budget, setBudget] = useState("");
  const [id, setId] = useState<number | null>(null);
  const [settledPosition, setSettled] = useState<Example | null>(null);
  const settled = !!settledPosition;
  useEffect(() => {
    const existing = Number(new URLSearchParams(location.search).get("position"));
    if (existing) setId(existing);
  }, []);
  const p = state.open.find(item => item.id === id && item.symbol === symbol);
  const tick = market[symbol];
  const {buffer, cap: modeled} = terms(symbol, tick);
  const locked = p ?? settledPosition;
  const cap = locked?.cap ?? modeled;
  const strike = locked?.strike ?? tick?.price;
  const mark = p && valuation(p, tick);
  const amount = locked?.amount ?? parseUsd(text);
  const valid = amount !== null && amount >= CONSTANTS.MIN_NOTIONAL;
  const history = tick && !settled ? swings(tick.points) : [];
  const loss = valid ? amount - payoffAtoms(0n, 1n, amount, buffer, cap) : 0n;
  const limit = parseUsd(budget);
  const sized = limit === null ? 0n : sizeForLoss(limit, buffer, state.cash);
  const overLimit = !locked && !!budget && (limit === null || loss > limit);
  const full = !p && !settled && state.open.length >= CONSTANTS.MAX_POSITIONS;
  const insufficient = !p && !settled && valid && amount > state.cash;
  function select(value: number | null) {
    setId(value);
    window.history.replaceState(null, "", location.pathname + (value ? "?position=" + value : ""));
  }
  function submit() {
    if (!valid || overLimit) return;
    if (settled) {
      setSettled(null);
      setText("100");
      setMove(-20);
    } else if (p) {
      if (act({kind:"settle", id:p.id, move})) {
        setSettled(p);
        select(null);
      }
    } else if (act({kind:"buy", symbol, amount})) select(state.next);
  }
  return <Shell>
    <div className="intro"><Link href="/">Choose a different asset</Link>
      <h1 className="asset"><Coin symbol={symbol}/>{name} buffer</h1>
      {symbol === "TSLA" && <p>Practice only. The price tracks the Tesla xStock token. You receive no shares or tokens.</p>}
      <p>At expiry, you take losses beyond the first {pct(buffer)}. {cap > 0 && <>Keep gains up to {pct(cap)}.</>}</p>
    </div>
    <div className="desk">
      <section className="surface">
        <h2>Payoff at expiry</h2>
        {cap > 0 ? <>
          <Scenario symbol={symbol} strike={strike} buffer={buffer} cap={cap} amount={valid ? amount : 0n} move={move} change={setMove} settled={settled}/>
          {history.length > 0 && <section className="swings" aria-label="Recent price moves">
            <h3>What if a recent move repeats?</h3>
            <p className="muted">Largest swings in 30 days of daily samples. Try the nearest whole percent at expiry. The same move could take longer or never happen.</p>
            <div className="pair">{history.map(({move,from,to}) => {
              const rounded = Math.round(move);
              const inRange = Math.abs(rounded) <= 100;
              return <button className="quiet" key={from + ":" + to} aria-pressed={inRange && rounded === move} disabled={!inRange} onClick={() => setMove(rounded)}>
                <span>{date.format(from)} – {date.format(to)}</span>
                <strong>{move > 0 ? "+" : ""}{move.toFixed(2)}%</strong>
                <span>{inRange ? "Try " + (rounded > 0 ? "+" : "") + rounded + "%" : "Outside slider range"}</span>
              </button>;
            })}</div>
          </section>}
          <p className="muted">Choose a hypothetical expiry price. The entry price and cap lock when you open a practice position.</p>
          <Attribution onchain={false}/>
        </> : <p role="status" className="empty">{loading ? "Fetching a market quote…" : tick ? "The modeled cap is below 2%. No offer is available." : "A fresh price and market history are required to open a position."}</p>}
        {settled && <p className="pill">Payout added to your practice cash.</p>}
      </section>
      <Card>
        <div className="asset"><Coin symbol={symbol}/><h2>{symbol}<small>30 days</small></h2><span className="pill">{settled ? "Settled" : p ? "Open" : "Model quote"}</span></div>
        {tick ? <>
          <div className="row"><strong className="num">${usd(tick.price)}</strong><span className="muted">{utc(tick.asOf)}</span></div>
          <Sparkline points={tick.points} />
          <p className="muted">30-day price history · {pct(tick.volBps)} annualized volatility</p>
        </> : <p className="muted">{loading ? "Loading prices…" : "Current market price unavailable."}</p>}
        {p && <div className="row">Estimated value<strong>{mark ? "$" + usd(mark.value) : "—"}</strong></div>}
        <Attribution onchain={false} />
        <div className="pair terms">
          <div>Loss buffer<strong>{pct(buffer)}</strong></div>
          <div>{locked ? "Locked cap" : "Model cap"}<strong>{cap ? "+" + pct(cap) : "—"}</strong></div>
        </div>
        <label>Amount in test USDC
          <input inputMode="decimal" value={locked ? (Number(locked.amount) / 1e6).toString() : text} disabled={!!p || settled} aria-invalid={!valid} onChange={e => setText(e.target.value)}/>
        </label>
        {!p && !settled && <div className="presets" role="group" aria-label="Position size shortcuts">
          {["50","100","250","500"].map(n => <button type="button" key={n} aria-pressed={text === n} disabled={Number(n)*1e6 > Number(state.cash)} onClick={() => setText(n)}>${n}</button>)}
        </div>}
        {!locked && <div className="riskSizer">
          {valid && <div className="row"><span>Loss if {symbol} falls to zero</span><strong>${usd(loss)}</strong></div>}
          <label>Maximum loss at expiry (optional)
            <input inputMode="decimal" placeholder="Enter a limit in test USDC" value={budget}
              aria-invalid={!!budget && limit === null} onChange={e => setBudget(e.target.value)} />
          </label>
          {budget && <div aria-live="polite">
            {limit === null ? "Enter a dollar amount with up to six decimals." : sized < CONSTANTS.MIN_NOTIONAL ?
              "No position of at least $20 fits your cash and loss limit." :
              <button className="quiet" onClick={() => setText(usd(sized).replace(/,/g, ""))}>
                Use ${usd(sized)} within limit
              </button>}
            {limit !== null && overLimit && <p role="alert">This amount exceeds your loss limit.</p>}
          </div>}
          <p className="muted">Applies to this quote at expiry only. Early exits can lose more.</p>
        </div>}
        {!valid && <span role="alert">Enter at least 20 test USDC with up to six decimal places.</span>}
        {full && <p role="alert">All eight slots are in use. <Link href="/positions">Close a position</Link> before opening another.</p>}
        {insufficient && <p role="alert">Not enough cash. <Link href="/positions">Deposit practice funds</Link>.</p>}
        {id && ready && !p && <p role="alert">This position is no longer available. <Link href="/positions">Review activity</Link>.</p>}
        {valid && cap > 0 && <ul className="outcomes">{outcomes(amount,buffer,cap).map(o => <li key={o.label}>{o.label}<strong>${usd(o.payout)}</strong></li>)}</ul>}
        <button className="big" disabled={!ready || !valid || overLimit || !cap || full || insufficient || (!!id && !p)} onClick={submit}>
          {settled ? "Try another amount" : p ? "Settle at this price" : "Open sample position"}
        </button>
        <Link className="viewCash" href="/positions">{p ? "Manage position or exit early" : "View positions and cash"}</Link>
      </Card>
    </div>
  </Shell>;
}
