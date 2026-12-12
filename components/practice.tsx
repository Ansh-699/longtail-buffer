"use client";

import { useState } from "react";
import Link from "next/link";
import { balances, earlyExit, sampleTerms } from "@/features/buffer/practice.ts";
import { parseUsd, pct, usd } from "@/features/buffer/model.ts";
import { Card, Choice, Shell } from "./ui.tsx";
import { Coin } from "./coin.tsx";
import { usePractice } from "./practice-provider.tsx";

export function PracticeAccount({ earn = false }: { earn?: boolean }) {
  const { state, ready, act } = usePractice()!;
  const { locked, escrow, mine, nav } = balances(state);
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
            <strong className="headline num">${usd(nav)}</strong>
            <div className="meter" aria-hidden="true">
              <div style={{width:pct(utilization)}} /><i style={{left:"80%"}} />
            </div>
            <div className="row"><span>{pct(utilization)} reserved</span><span>80% limit</span></div>
          </div>
          <p className="muted">The pool value uses simulated midterm prices.</p>
          <div className="row"><span>Reserved for gains</span><strong>${usd(locked)}</strong></div>
          <div className="row"><span>Buyer principal held</span><strong>${usd(escrow)}</strong></div>
          <div className="row"><span>Your share value</span><strong>${usd(mine)}</strong></div>
          {state.owned > 0n && (state.redeeming === 0n
            ? <button className="quiet" onClick={() => act({ kind: "redeem" })}>Request redemption</button>
            : <button onClick={() => act({ kind: "release" })}>Skip the practice delay and redeem</button>)}
          <p className="muted">Locked capital limits redemptions. Trading gains reduce the pool’s value. This example skips the network delay and has no external hedge.</p>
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
          {state.open.map(p => <div key={p.id} className="holding">
            <div className="row"><strong className="asset"><Coin symbol={p.symbol} />{p.symbol} · ${usd(p.amount)}</strong><span className="pill">{pct(sampleTerms[p.symbol].buffer)} buffer</span></div>
            <p className="muted">Day 15 example at unchanged spot · estimated exit ${usd(earlyExit(p))} after a 0.25% spread.</p>
            <div className="actions">
              <Link className="action" href={"/buy/" + p.symbol + "?position=" + p.id}>Review payout</Link>
              {p.exiting ? <>
                <button onClick={() => act({ kind: "fill", id: p.id })}>Fill exit</button>
                <button className="quiet" onClick={() => act({ kind: "cancel", id: p.id })}>Cancel exit</button>
              </> : <button className="quiet" onClick={() => act({ kind: "request", id: p.id })}>Request early exit</button>}
            </div>
          </div>)}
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
        <button disabled={!valid} onClick={() => amount && act({kind: earn ? "provide" : direction, amount})}>{earn ? "Add to pool" : direction === "deposit" ? "Deposit cash" : "Withdraw cash"}</button>
        <p className="muted">Practice balances stay in this browser tab. No real funds are used.</p>
        {!earn && <button className="quiet" onClick={() => { if (confirm("Clear this tab’s positions, pool shares and practice activity?")) act("reset"); }}>Reset practice</button>}
      </Card>
    </div>
  </Shell>;
}
