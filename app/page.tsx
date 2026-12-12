"use client";

import { useState } from "react";
import Link from "next/link";

import { CONSTANTS } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { Attribution, Card, Shell, cashOf } from "@/components/ui.tsx";
import { Coin } from "@/components/coin.tsx";
import { Scenario } from "@/components/payoff.tsx";
import { BUFFER_CONFIG, configured } from "@/features/buffer/config.ts";
import { buyable, freshPrice, listingFor, offer, pct, usd } from "@/features/buffer/model.ts";
import { sampleTerms } from "@/features/buffer/practice.ts";
import { useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Home() {
  const account = useAccount();
  const {data:rollup, error} = useRollup(account.address);
  const base = useBase(account.address).data;
  const now = useNow();
  const [move, setMove] = useState(-20);
  const [symbol, setSymbol] = useState<"SOL" | "BTC">("SOL");
  const offers = BUFFER_CONFIG.assets.map(asset => {
    const terms = sampleTerms[asset.symbol];
    if (!configured()) return terms;
    if (error) return null;
    const listing = listingFor(buyable(rollup?.table ?? null, rollup?.board ?? null, asset.index, now), 30);
    const quote = offer(listing, rollup?.board ?? null, CONSTANTS.BUFFER_TIERS.indexOf(terms.buffer), now);
    return quote.ok ? {buffer: quote.bufferBps, cap: quote.capBps} : null;
  });
  const selected = offers[BUFFER_CONFIG.assets.findIndex(a => a.symbol === symbol)];

  return (
    <Shell cash={cashOf(rollup, base)}>
      <div className="intro">
        <h1>Choose your buffer</h1>
        <p>Limit your upside to absorb the first 5% or 10% of a decline. You take losses beyond that.</p>
      </div>
      {error && configured() && <p role="alert" className="error">Quotes unavailable. Reconnecting to the price board.</p>}
      <div className="desk">
        <div className="stack">
          <section className="surface">
            <div className="row compareHead"><h2>What happens to $100?</h2>
              <div className="switch">{BUFFER_CONFIG.assets.map(a =>
                <button key={a.symbol} aria-pressed={a.symbol === symbol} onClick={() => setSymbol(a.symbol)}>{a.symbol}</button>)}</div>
            </div>
            {selected ? <>
              <Scenario symbol={symbol} {...selected} amount={100_000_000n} move={move} change={setMove} />
              <p className="muted">Example at 30 days. Move the slider to compare payouts.</p>
              {configured() && <Attribution />}
            </> : <p className="empty" role="status">Waiting for a fresh {symbol} quote.</p>}
          </section>
        </div>
        <div className="stack">
          {BUFFER_CONFIG.assets.map((asset, i) => {
            const price = rollup?.board?.assets[asset.index];
            const quote = offers[i];
            return <Card key={asset.symbol}>
              <div className="asset"><Coin symbol={asset.symbol}/><h2>{asset.name}<small>{asset.symbol}</small></h2>
                <span className="muted">{configured() && freshPrice(price, now) ? "$"+usd(price.price) : "30 days"}</span>
              </div>
              {quote && !error ? <div className="pair terms">
                <div>Loss buffer<strong>{pct(quote.buffer)}</strong></div>
                <div>Gain cap<strong>+{pct(quote.cap)}</strong></div>
              </div> : <p className="muted">Waiting for a current offer.</p>}
              <Link className="big" href={"/buy/"+asset.symbol}>{configured() ? "Buy" : "Try"} {asset.symbol} with a buffer</Link>
              {configured() && <Attribution />}
            </Card>;
          })}
        </div>
      </div>
      <Link className="more" href="/how">Compare terms, volatility and risks ↗</Link>
    </Shell>
  );
}
