"use client";

import { useState } from "react";
import Link from "next/link";
import { balances, buffers, valuation } from "@/features/buffer/practice.ts";
import { parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { Attribution, Card, Choice, Shell } from "./ui.tsx";
import { Coin } from "./coin.tsx";
import { usePractice } from "./practice-provider.tsx";

export function PracticeAccount({ earn = false }: { earn?: boolean }) {
  const { state, ready, act, market } = usePractice()!;
  const { locked, escrow, mine, nav } = balances(state, market);
  const utilization = Number(locked * 10000n / state.pool);
  const [value, setValue] = useState("100");
  const [direction, setDirection] = useState<"deposit" | "withdraw">("deposit");
  const amount = parseUsd(value);
  const max = earn || direction === "withdraw" ? state.cash : state.wallet;
  const valid = ready && amount !== null && amount > 0n && amount <= max;
  return <Shell>
    <div className="intro"><h1>{earn ? "Liquidity pool" : "Your positions"}</h1>
      <p>{earn ? "Supply practice cash to take the other side of each position. The pool can lose money." : "Settle a position at a chosen price or review an early exit."}</p>
    </div>
    <div className="desk">
      <div className="stack">
        {earn ? <Card title="Pool overview" wide>
          <div className="accountTotal">
            <span>Estimated net asset value</span>
            <strong className="headline num">{nav === null ? "—" : "$" + usd(nav)}</strong>
            <div className="meter" aria-hidden="true">
              <div style={{width:pct(utilization)}} /><i style={{left:"80%"}} />
            </div>
            <div className="row"><span>{pct(utilization)} reserved</span><span>80% limit</span></div>
          </div>
          <p className="muted">{nav === null ? "Waiting for current market prices to value positions. Deposits and redemptions are on hold." : "Open positions are valued at current market prices and realized volatility."}</p>
          <div className="row"><span>Reserved for gains</span><strong>${usd(locked)}</strong></div>
          <div className="row"><span>Buyer principal held</span><strong>${usd(escrow)}</strong></div>
          <div className="row"><span>Your share value</span><strong>{mine === null ? "—" : "$" + usd(mine)}</strong></div>
          {state.owned > 0n && (state.redeeming === 0n
            ? <button className="quiet" onClick={() => act({ kind: "redeem" })}>Request redemption</button>
            : <button disabled={nav === null} onClick={() => act({ kind: "release" })}>Skip the practice delay and redeem</button>)}
          <p className="muted">Locked capital limits redemptions. Trading gains reduce the pool’s value. This example skips the network delay and has no external hedge.</p>
          <Attribution onchain={false}/>
        </Card> : <Card title="Open positions" wide>
          <div className="accountTotal">
            <span>Principal held</span>
            <strong className="headline num">${usd(escrow)}</strong>
            <div className="slots" aria-hidden="true">
              {Array.from({length:8}, (_, i) => <i key={i} data-filled={i < state.open.length} />)}
            </div>
            <span>{state.open.length} of 8 slots used</span>
          </div>
          {state.open.length === 0 && <div className="empty"><p>No positions open. Choose an asset to see how a buffer works.</p><Link href="/">Explore positions</Link></div>}
          {state.open.map(p => {
            const tick = market[p.symbol];
            const mark = valuation(p, tick);
            return <div key={p.id} className="holding">
            <div className="row"><strong className="asset"><Coin symbol={p.symbol} />{p.symbol} · ${usd(p.amount)}</strong><span className="pill">{pct(buffers[p.symbol])} buffer</span></div>
            <p className="muted">Entry ${usd(p.strike)} · Locked cap {pct(p.cap)}</p>
            {mark && tick ? <>
              <div className="row"><span>{p.symbol === "TSLA" ? "Tesla xStock" : p.symbol} now</span><strong>${usd(tick.price)}</strong></div>
              <div className="row"><span>Estimated value</span><strong>${usd(mark.value)}</strong></div>
              <p className="muted">Estimated exit ${usd(mark.exit)} after a 0.25% spread, subject to the exit ceiling.</p>
            </> : <p className="muted">Waiting for current prices to estimate an early exit.</p>}
            <div className="actions">
              <Link className="action" href={"/buy/" + p.symbol + "?position=" + p.id}>Review payout</Link>
              {p.exiting ? <>
                <button disabled={!mark} onClick={() => act({ kind: "fill", id: p.id })}>Fill exit</button>
                <button className="quiet" onClick={() => act({ kind: "cancel", id: p.id })}>Cancel exit</button>
              </> : <button className="quiet" onClick={() => act({ kind: "request", id: p.id })}>Request early exit</button>}
            </div>
          </div>;
          })}
          {state.open.length > 0 && <Attribution onchain={false}/>}
        </Card>}
        <Card title="Practice activity" wide>
          {state.history.length === 0 ? <p className="muted">Your last 30 actions will appear here.</p> :
            state.history.map((item, i) => <div className="row entry" key={i}><span>{item.label}</span>
              <strong className={item.amount > 0n ? "credit num" : "num"}>{item.amount === 0n ? "No cash change" : (item.amount > 0n ? "+$" : "−$") + usd(item.amount > 0n ? item.amount : -item.amount)}</strong></div>)}
        </Card>
      </div>
      <Card title={earn ? "Provide liquidity" : "Practice cash"}>
        <div className="row"><span>Available</span><strong className="num">${usd(state.cash)}</strong></div>
        {!earn && <>
          <div className="row"><span>Simulated wallet</span><strong className="num">${usd(state.wallet)}</strong></div>
          <Choice label="Transfer direction" value={direction} onChange={setDirection} options={[{value:"deposit",label:"Deposit"},{value:"withdraw",label:"Withdraw"}]} />
        </>}
        <label>Amount in test USDC<input inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} aria-invalid={!valid} /></label>
        <div className="presets" role="group" aria-label="Amount shortcuts">
          {["50","100","250"].map(n => <button type="button" key={n} aria-pressed={value === n} disabled={Number(n)*1e6 > Number(max)} onClick={() => setValue(n)}>${n}</button>)}
          <button type="button" disabled={max === 0n} onClick={() => setValue((Number(max)/1e6).toString())}>Max</button>
        </div>
        {!valid && ready && <span role="alert">Enter an amount above zero and up to ${usd(max)}.</span>}
        <button disabled={!valid || (earn && nav === null)} onClick={() => amount && act({kind: earn ? "provide" : direction, amount})}>{earn ? "Add to pool" : direction === "deposit" ? "Deposit cash" : "Withdraw cash"}</button>
        <p className="muted">Practice balances stay in this tab for up to 20 hours. No real funds are used.</p>
        {!earn && <button className="quiet" onClick={() => { if (confirm("Clear this tab’s positions, pool shares and practice activity?")) act("reset"); }}>Reset practice</button>}
      </Card>
    </div>
  </Shell>;
}
