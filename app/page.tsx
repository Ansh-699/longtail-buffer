"use client";

import { useState } from "react";
import Link from "next/link";

import { CONSTANTS } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { Attribution, PracticeNotice, Shell, cashOf } from "@/components/ui.tsx";
import { Coin } from "@/components/coin.tsx";
import { Sculpture } from "@/components/sculpture.tsx";
import { Scenario } from "@/components/payoff.tsx";
import { BUFFER_CONFIG, configured } from "@/features/buffer/config.ts";
import { buyable, freshPrice, listingFor, offer, pct, usd } from "@/features/buffer/model.ts";
import { buffers, practiceAssets, terms, type PracticeAsset } from "@/features/buffer/practice.ts";
import { usePractice } from "@/components/practice-provider.tsx";
import { useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Home() {
  const account = useAccount();
  const practice = usePractice();
  const {data:rollup, error} = useRollup(account.address);
  const base = useBase(account.address).data;
  const now = useNow(rollup);
  const [move, setMove] = useState(-20);
  const [symbol, setSymbol] = useState<PracticeAsset["symbol"]>("SOL");
  const assets = practice ? practiceAssets : BUFFER_CONFIG.assets;
  const offers = assets.map(asset => {
    if (practice) {
      const model = terms(asset.symbol, practice.market[asset.symbol]);
      return model.cap ? model : null;
    }
    if (error || !("index" in asset)) return null;
    const listing = listingFor(buyable(rollup?.table ?? null, rollup?.board ?? null, asset.index, now), 30);
    const quote = offer(listing, rollup?.board ?? null, CONSTANTS.BUFFER_TIERS.indexOf(buffers[asset.symbol]), now);
    return quote.ok ? {buffer: quote.bufferBps, cap: quote.capBps} : null;
  });
  const selected = offers[assets.findIndex(a => a.symbol === symbol)];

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
        </div>
        <Sculpture symbol={symbol} move={move} />
        <div className="quotes">
          {error && configured() && <p role="alert" className="error">Quotes unavailable. Reconnecting to the price board.</p>}
          {assets.map((asset, i) => {
            const price = "index" in asset ? rollup?.board?.assets[asset.index] : undefined;
            const quote = offers[i];
            const tick = practice?.market[asset.symbol];
            return <Link key={asset.symbol} className="quote" href={"/buy/"+asset.symbol}
              aria-label={(configured() ? "Buy " : "Try ") + asset.symbol + " with a buffer"}
              onPointerEnter={e => { if (quote && e.pointerType !== "touch") setSymbol(asset.symbol); }}
              onFocus={() => { if (quote) setSymbol(asset.symbol); }}>
              <span className="asset"><Coin symbol={asset.symbol}/><strong>{asset.name}
                <small>{tick ? "$" + usd(tick.price) : configured() && freshPrice(price, now) ? "$"+usd(price.price) : asset.symbol}</small>
              </strong></span>
              {quote && !error ? <>
                <span className="term">Loss buffer<strong>{pct(quote.buffer)}</strong></span>
                <span className="term cap">{practice ? "Model cap" : "Gain cap"}<strong>+{pct(quote.cap)}</strong></span>
              </> : <span className="pending">{tick ? "Modeled cap below 2%" : practice && !practice.loading ? "No current offer" : "Waiting for a current offer."}</span>}
              <span className="next"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 12h15m-6-6 6 6-6 6" />
              </svg></span>
            </Link>;
          })}
          {configured() ? <Attribution /> : <PracticeNotice />}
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
        {selected ? <>
          <Scenario symbol={symbol} strike={practice?.market[symbol]?.price} {...selected} amount={100_000_000n} move={move} change={setMove} />
          <Attribution onchain={configured()} />
        </> : <p className="empty" role="status">{practice?.market[symbol] ? "The modeled cap is below 2%. No offer is available." : "Waiting for a fresh " + symbol + " quote."}</p>}
        <Link className="more" href="/how">Compare terms, volatility and risks ↗</Link>
      </section>
    </Shell>
  );
}
