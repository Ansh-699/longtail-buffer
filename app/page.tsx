"use client";

import Link from "next/link";

import { CONSTANTS } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { Attribution, Card, Shell, cashOf } from "@/components/ui.tsx";
import { BUFFER_CONFIG } from "@/features/buffer/config.ts";
import { buyable, pct, usd } from "@/features/buffer/model.ts";
import { useBase, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Home() {
  const account = useAccount();
  const rollup = useRollup(account.address).data;
  const base = useBase(account.address).data;
  const now = useNow();

  return (
    <Shell cash={cashOf(rollup, base)}>
      <div className="prose" style={{ textAlign: "center", justifyItems: "center" }}>
        <h1>Buy it. The first 10% of a fall is not yours.</h1>
        <p className="lede">
          Pick SOL or bitcoin and an amount. For 30 days, losses inside the buffer are absorbed. Gains are yours up to a cap shown before you buy. No fee, no
          premium: the cap is the price.
        </p>
      </div>
      <div className="grid" style={{ maxWidth: "44rem" }}>
        {BUFFER_CONFIG.assets.map((asset) => {
          const price = rollup?.board?.assets[asset.index];
          const listings = buyable(rollup?.table ?? null, rollup?.board ?? null, asset.index, now);
          const caps = listings.flatMap((listing) => listing.quote?.capBps ?? []).filter((cap) => cap > 0);
          const fresh = price && price.price > 0n && now - Number(price.publishTime) <= CONSTANTS.MAX_PRICE_AGE;
          return (
            <Card key={asset.symbol}>
              <div className="row">
                <h2>{asset.name}</h2>
                <span className="num muted">{fresh ? `$${usd(price.price)}` : "no live price"}</span>
              </div>
              <p className="muted" style={{ margin: 0 }}>
                {caps.length > 0 ? `Capped at up to +${pct(Math.max(...caps))}` : "No cap on offer right now"}
              </p>
              <Link href={`/buy/${asset.symbol}`}>
                <button className="big">Buy {asset.symbol} with a buffer</button>
              </Link>
              <Attribution />
            </Card>
          );
        })}
      </div>
      <p className="muted" style={{ maxWidth: "40rem", textAlign: "center", margin: 0 }}>
        The other side is a pool that sets aside your largest possible gain the moment you buy, so it can always pay.{" "}
        <Link href="/how">How it works and what can go wrong</Link>.
      </p>
    </Shell>
  );
}
