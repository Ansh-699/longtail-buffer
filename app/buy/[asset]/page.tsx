"use client";

import { use, useState } from "react";
import Link from "next/link";

import { CONSTANTS, payoffAtoms } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { DOWN_NOTICE, useService } from "@/components/service-provider.tsx";
import { ActivityLog, Attribution, Card, Needs, Shell, Sparkline, cashOf } from "@/components/ui.tsx";
import { BUFFER_CONFIG, TOKEN, assetBySymbol } from "@/features/buffer/config.ts";
import { BUFFERS, bufferSentence, buyable, capacity, capsLine, depositNeeded, freshPrice, listingFor, minCap, offer, outcomes, parseUsd, pct, pricingNote, sizeForLoss, tokens, usd } from "@/features/buffer/model.ts";
import { useActions, useBase, useChart, useNow, useRollup } from "@/features/buffer/use-buffer.ts";

import { Coin } from "@/components/coin.tsx";
import { Posted, Scenario, Swings } from "@/components/payoff.tsx";

export default function Buy({ params }: { params: Promise<{ asset: string }> }) {
  const symbol = use(params).asset.toUpperCase();
  const asset = assetBySymbol(symbol);
  const account = useAccount();
  const service = useService();
  const { data: rollup, error: rollupError, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, error: baseError, refresh: refreshBase } = useBase(account.address);
  const now = useNow(rollup);
  const actions = useActions(account.signer, account.getToken, base, () => {
    refreshRollup();
    refreshBase();
  });
  const [move, setMove] = useState(-20);
  const [amount, setAmount] = useState("100");
  const [budget, setBudget] = useState("");
  const chart = useChart(asset?.symbol);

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
  const tier = CONSTANTS.BUFFER_TIERS.indexOf(BUFFERS[asset.symbol]);
  const quoted = offer(listing, rollupError ? null : rollup?.board ?? null, tier, now);
  // The fair cap beside the cap on sale, when the service's reading is of this quote.
  const caps = quoted.ok ? capsLine(service.status?.quotes, listing, quoted.bufferBps, quoted.capBps) : null;
  const price = rollup?.board?.assets[asset.index];
  const notional = parseUsd(amount);
  const cash = cashOf(rollup, base);
  const wallet = base?.usdc ?? 0n;
  const hasAccount = Boolean(base?.receipt);
  const bufferBps = CONSTANTS.BUFFER_TIERS[tier];
  // What can be spent on a position: cash in the account and what the wallet could still deposit.
  const spendable = (cash ?? 0n) + wallet;
  const limit = parseUsd(budget);
  const sized = limit === null ? 0n : sizeForLoss(limit, bufferBps, spendable);
  const loss = quoted.ok && notional !== null && notional >= CONSTANTS.MIN_NOTIONAL ? notional - payoffAtoms(0n, 1n, notional, bufferBps, quoted.capBps) : null;
  const overLimit = budget !== "" && (limit === null || (loss !== null && loss > limit));

  let blocked: string | null = null;
  let short = 0n;
  if (!account.authenticated) blocked = "Connect a wallet to buy.";
  else if (service.paused) blocked = "Buying is paused until the service’s fee account is topped up.";
  else if (service.down) blocked = `${DOWN_NOTICE}.`;
  else if (baseError || rollupError || !base?.config || !rollup?.pool || !account.address) blocked = "Waiting for current network balances and limits.";
  else if (base.released) blocked = "This account is being closed. Finish closing it on the Positions page.";
  else if (actions.syncingDeposit) blocked = "Deposit confirmed. Waiting for the updated balance.";
  else if (hasAccount && cash === null) blocked = "Waiting for your rollup account.";
  else if (base.config.pause & CONSTANTS.PAUSE_TRADING) blocked = "Buying is paused.";
  else if (!quoted.ok) blocked = quoted.reason;
  else if (notional === null) blocked = `Enter an amount in ${TOKEN}.`;
  else if (notional < CONSTANTS.MIN_NOTIONAL) blocked = `The smallest position is ${tokens(CONSTANTS.MIN_NOTIONAL)}.`;
  else if (overLimit) blocked = "This amount exceeds your loss limit.";
  else if (rollup.user?.positions.every(p => p.state !== CONSTANTS.POSITION_EMPTY)) blocked = "All eight position slots are in use.";
  else if (listing) {
    blocked = capacity(notional, quoted.capBps, listing.series, rollup.pool, base.config);
    if (!blocked && (cash === null || cash < notional)) {
      if (base.config.pause & CONSTANTS.PAUSE_DEPOSITS) blocked = "Deposits are paused.";
      else {
        blocked = `You have ${tokens(cash ?? 0n)} to spend. Deposit first.`;
        short = depositNeeded(notional, cash, hasAccount);
      }
    }
  }

  return (
    <Shell cash={cash}>
      <div className="intro"><Link href="/">Choose a different asset</Link>
        <h1 className="asset"><Coin symbol={asset.symbol}/>{asset.name} buffer</h1>
        <p>30 days · {pct(bufferBps)} loss buffer. The gain cap is priced by the service’s model and fixed when you buy.</p>
      </div>
      <div className="desk">
      <Card title="Payoff at expiry" wide>
        {quoted.ok ? <>
          <Scenario symbol={asset.symbol} strike={freshPrice(price, now) ? Number(price.price) : undefined} buffer={quoted.bufferBps} cap={quoted.capBps}
            amount={notional ?? 0n} move={move} change={setMove} test />
          <Swings points={chart} move={move} change={setMove} />
        </> : <p role="status" className="empty">{rollup || rollupError ? quoted.reason : "Reading the price board…"}</p>}
        <Attribution />
      </Card>
      <Card>
        <div className="asset">
          <Coin symbol={asset.symbol}/><h2>{asset.symbol}<small>30 days</small></h2>
          <strong className="num" style={{ marginLeft:"auto", fontSize: "1.25rem" }}>
            {freshPrice(price, now) ? `$${usd(price.price)}` : "—"}
          </strong>
        </div>
        {freshPrice(price, now) && <p className="muted" style={{ margin: 0 }}>Price <Posted age={now - Number(price.publishTime)} />.</p>}
        {chart.length > 1 && <Sparkline points={chart} />}
        <Attribution />
        <div className="promise" aria-live="polite">
          <div>
            <span className="muted">Loss buffer</span>
            <strong className="num">{pct(bufferBps)}</strong>
          </div>
          <div>
            <span className="muted">Model-priced cap</span>
            <strong className="num">{quoted.ok ? `+${pct(quoted.capBps)}` : "—"}</strong>
          </div>
        </div>
        <p className="muted" style={{ margin: 0 }}>{bufferSentence(bufferBps)}</p>
        {!quoted.ok && (rollup || rollupError) && <p className="muted">{quoted.reason}</p>}
        <label>
          Amount in {TOKEN}
          <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} aria-invalid={notional === null} />
        </label>
        {quoted.ok && (
          <>
            {notional !== null && notional > 0n && (
              <ul className="outcomes">
                {outcomes(notional, quoted.bufferBps, quoted.capBps).map((outcome) => (
                  <li key={outcome.label}>
                    <span>{outcome.label}</span>
                    <span className="num">you get {tokens(outcome.payout)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="riskSizer">
              {loss !== null && <div className="row"><span>Loss if {asset.symbol} falls to zero</span><strong>{tokens(loss)}</strong></div>}
              <label>Maximum loss at expiry (optional)
                <input inputMode="decimal" placeholder={`Enter a limit in ${TOKEN}`} value={budget}
                  aria-invalid={budget !== "" && limit === null} onChange={e => setBudget(e.target.value)} />
              </label>
              {budget && <div aria-live="polite">
                {limit === null ? "Enter an amount with up to six decimals." : sized < CONSTANTS.MIN_NOTIONAL ?
                  `No position of at least ${tokens(CONSTANTS.MIN_NOTIONAL)} fits your balance and loss limit.` :
                  <button className="quiet" onClick={() => setAmount(usd(sized).replace(/,/g, ""))}>
                    Use {tokens(sized)} within limit
                  </button>}
              </div>}
              <p className="muted">Applies to this quote at expiry only. Early exits can lose more.</p>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              Expires <time dateTime={new Date(quoted.expiry * 1000).toISOString()}>{new Date(quoted.expiry * 1000).toLocaleString("en-GB", {
                timeZone: "UTC", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
              })} UTC</time>. The average price over the last 30 minutes determines your payout.
              You bear losses beyond the buffer. Minimum gain cap at purchase is {pct(minCap(quoted.capBps))}.
            </p>
            <p className="muted" style={{ margin: 0 }}>{pricingNote(base?.config?.exitSpreadBps)}</p>
            {caps && <p className="muted" style={{ margin: 0 }}>{caps}</p>}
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
        <Needs />
        {account.authenticated && short > 0n && wallet >= short && (
          <button className="quiet" disabled={actions.busy} onClick={() => void actions.deposit(short)}>
            Deposit {tokens(short)} from your wallet (one signature; the sponsor pays the network fee)
          </button>
        )}
        {account.authenticated && short > 0n && wallet < short && (
          <p className="muted">
            Wallet balance is {tokens(wallet)}. {BUFFER_CONFIG.faucet ? <><Link href="/positions">Get test USDC on the Positions page</Link>, then deposit.</> : "Use only the configured token on this cluster."} Wallet <span className="num">{account.address}</span>.
          </p>
        )}
        <ActivityLog log={actions.log} />
      </Card>
      </div>
    </Shell>
  );
}
