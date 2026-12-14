"use client";

import { useState } from "react";
import Link from "next/link";

import { CONSTANTS, type AssetInfo } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { Attribution, Needs, Shell, cashOf } from "@/components/ui.tsx";
import { Coin } from "@/components/coin.tsx";
import { Sculpture } from "@/components/sculpture.tsx";
import { Posted, Scenario } from "@/components/payoff.tsx";
import { BUFFER_CONFIG } from "@/features/buffer/config.ts";
import { BUFFERS, buyable, freshPrice, listingFor, offer, pct, usd } from "@/features/buffer/model.ts";
import { useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Home() {
  const account = useAccount();
  const {data:rollup, error} = useRollup(account.address);
  const base = useBase(account.address).data;
  const now = useNow(rollup);
  const [move, setMove] = useState(-20);
  const [symbol, setSymbol] = useState<AssetInfo["symbol"]>("SOL");
  const assets = BUFFER_CONFIG.assets;
  const board = error ? null : rollup?.board ?? null;
  const offers = assets.map(asset => {
    const listing = listingFor(buyable(rollup?.table ?? null, board, asset.index, now), 30);
    return offer(listing, board, CONSTANTS.BUFFER_TIERS.indexOf(BUFFERS[asset.symbol]), now);
  });
  const at = assets.findIndex(a => a.symbol === symbol);
  const selected = offers[at];
  const spot = board?.assets[assets[at].index];
  const ages = assets.map(asset => board?.assets[asset.index]).filter(price => freshPrice(price, now)).map(price => now - Number(price.publishTime));

  return (
    <Shell cash={cashOf(rollup, base)}>
      <div className="hero">
        <div className="heroIntro">
          <div className="eyebrow">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
              <rect x="3" y="5" width="18" height="16" rx="4"/><path d="M7.5 2v6M16.5 2v6M3 11h18"/>
            </svg>
            30-day positions
          </div>
          <h1>Choose your <span>buffer</span></h1>
          <p>Trade some upside for a cushion against the first 5% or 10% of a drop. You take any loss beyond it.</p>
          <Needs />
        </div>
        <Sculpture symbol={symbol} move={move} />
        <div className="quotes">
          {error && <p role="alert" className="error">Quotes unavailable. Reconnecting to the price board.</p>}
          {assets.map((asset, i) => {
            const price = board?.assets[asset.index];
            const quote = offers[i];
            return <Link key={asset.symbol} className="quote" href={"/buy/"+asset.symbol}
              aria-label={"Buy " + asset.symbol + " with a buffer"}
              onPointerEnter={e => { if (quote.ok && e.pointerType !== "touch") setSymbol(asset.symbol); }}
              onFocus={() => { if (quote.ok) setSymbol(asset.symbol); }}>
              <span className="asset"><Coin symbol={asset.symbol}/><strong>{asset.name}
                <small>{freshPrice(price, now) ? "$"+usd(price.price) : asset.symbol}</small>
              </strong></span>
              {quote.ok ? <>
                <span className="term">Loss buffer<strong>{pct(quote.bufferBps)}</strong></span>
                <span className="term cap">Model-priced cap<strong>+{pct(quote.capBps)}</strong></span>
              </> : <span className="pending">{rollup ? quote.reason : "Reading the price board…"}</span>}
              <span className="next"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 12h15m-6-6 6 6-6 6" />
              </svg></span>
            </Link>;
          })}
          {ages.length > 0 && <p className="muted">Prices <Posted age={Math.max(...ages)} />. Caps are priced by the service’s model.</p>}
          <Attribution />
        </div>
      </div>
      <section className="surface simulator">
        <div className="row compareHead">
          <div>
            <p className="eyebrow">Payout simulator</p>
            <h2>What happens to $100?</h2>
          </div>
          <div className="switch">{assets.map(a =>
            <button key={a.symbol} aria-pressed={a.symbol === symbol} onClick={() => setSymbol(a.symbol)}><Coin symbol={a.symbol} />{a.symbol}</button>)}</div>
        </div>
        {selected.ok ? <>
          <Scenario symbol={symbol} strike={freshPrice(spot, now) ? Number(spot.price) : undefined} buffer={selected.bufferBps} cap={selected.capBps} amount={100_000_000n} move={move} change={setMove} />
          <Attribution />
        </> : <p className="empty" role="status">{rollup ? selected.reason : "Reading the price board…"}</p>}
        <Link className="more" href="/how">Compare terms, volatility and risks ↗</Link>
      </section>
    </Shell>
  );
}
