"use client";

import { useId, useState } from "react";
import { payoff, payoffAtoms, type AssetInfo } from "@/clients/buffer/src/index.ts";
import { BUFFER_CONFIG, TOKEN } from "@/features/buffer/config.ts";
import { freshPrice, modelCap, payoffCurve, pct, pricingNote, swings, usd } from "@/features/buffer/model.ts";
import { useBase, useChart, useNow, useRollup } from "@/features/buffer/use-buffer.ts";
import { Attribution } from "./ui.tsx";

export function PayoffDiagram({ bufferBps, capBps, move = 0 }: { bufferBps: number; capBps: number; move?: number }) {
  const gradientId = useId();
  const span = Math.max(40, Math.abs(move), Math.ceil(capBps / 100 + 10));
  const x = (n: number) => 247 + n / span * 212;
  const y = (n: number) => 117 - n / span * 92;
  const points = payoffCurve(bufferBps, capBps, 1 - span / 100, 1 + span / 100).map(([a, b]) =>
    x((a - 1) * 100) + "," + y((b - 1) * 100)).join(" ");
  const gain = (payoff(1 + move / 100, bufferBps / 1e4, capBps / 1e4) - 1) * 100;
  return <svg className="payoff" viewBox="-11 -4 504 252" role="img" aria-label={"Expiry return for a " + pct(bufferBps) + " buffer and " + pct(capBps) + " gain cap"}>
    <defs>
      <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
        <stop stopColor="#47d8be" stopOpacity=".25" />
        <stop offset="1" stopColor="#47d8be" stopOpacity="0" />
      </linearGradient>
    </defs>
    <rect x={x(-bufferBps / 100)} y="16" width={x(0) - x(-bufferBps / 100)} height="201" fill="var(--shade)" />
    {[-span, -span / 2, 0, span / 2, span].map(n => <g key={n}>
      <line className="axis" x1={x(-span)} y1={y(n)} x2={x(span)} y2={y(n)} strokeDasharray={n ? "3 4" : undefined} />
      <text x="29" y={y(n)+4} textAnchor="end">{n}%</text>
      <text x={x(n)} y="233" textAnchor="middle">{n > 0 ? "+" : ""}{n}%</text>
    </g>)}
    <polygon fill={`url(#${gradientId})`} points={`${points} ${x(span)},217 ${x(-span)},217`} />
    <line className="asset" x1={x(-span)} x2={x(span)} y1={y(-span)} y2={y(span)} />
    <polyline className="line" points={points} />
    <text className="annotation" x={x(span)-4} y={y(capBps / 100)-9} textAnchor="end">Cap +{pct(capBps)}</text>
    <text className="annotation" x={x(-bufferBps / 200)} y="12" textAnchor="middle">{pct(bufferBps)} buffer</text>
    <line x1={x(move)} x2={x(move)} y1={y(gain)} y2={217} stroke="var(--accent)" strokeDasharray="3 4"/>
    <circle cx={x(move)} cy={y(move)} r="4" fill="var(--muted)" />
    <circle cx={x(move)} cy={y(gain)} r="11" fill="var(--accent)" opacity=".15" />
    <circle cx={x(move)} cy={y(gain)} r="6" stroke="var(--card)" strokeWidth="2.5" fill="var(--accent)" />
  </svg>;
}

/**
 * The payoff chart with its slider. `test` says the amount is the position
 * being sized, in test tokens; without it the amount is a hypothetical
 * $100, written in dollars.
 */
export function Scenario({symbol, buffer, cap, amount, move, change, strike, settled = false, test = false}: {
  symbol: string; buffer: number; cap: number; amount: bigint; move: number; change: (x:number)=>void; settled?: boolean; strike?: number; test?: boolean;
}) {
  const payout = payoffAtoms(BigInt(100 + move), 100n, amount, buffer, cap);
  const holding = amount * BigInt(100 + move) / 100n;
  const money = (atoms: bigint) => test ? <>{usd(atoms)} <span className="unit">{TOKEN}</span></> : <>${usd(atoms)}</>;
  return <div className="scenario">
    <div className="chart">
      <div className="legendRow"><span className="legend">With Buffer</span><span className="legend raw">Holding {symbol}</span></div>
      <PayoffDiagram bufferBps={buffer} capBps={cap} move={move} />
    </div>
    <div className="controls">
      <label><span className="row"><span>{symbol} change at expiry</span><strong className="num">{move > 0 ? "+" : ""}{move}%</strong></span>
        <input type="range" min="-100" max="100" value={move} disabled={settled} onChange={e => change(e.target.valueAsNumber)} />
      </label>
      {strike !== undefined && <p className="muted num">Entry ${usd(strike)} · Scenario ${usd(strike * (100 + move) / 100)}</p>}
      {!settled && <div className="presets" role="group" aria-label="Price scenarios">
        {[-40, -20, -5, 0, 20, 40].map(n => <button type="button" key={n} aria-pressed={move === n} onClick={() => change(n)}>{n > 0 ? "+" : ""}{n}%</button>)}
      </div>}
      <div className="comparison num">
        <div role="status">{settled ? "Settled" : "Estimated payout"}<strong>{money(payout)}</strong></div>
        <div>Holding {symbol}<strong>{money(holding)}</strong></div>
      </div>
      <p className="insight">{payout === holding ? "Both choices pay the same at this price." :
        <>With Buffer, you get {money(payout > holding ? payout - holding : holding - payout)} {payout > holding ? "more" : "less"} than holding {symbol}.</>}</p>
    </div>
  </div>;
}

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The largest fall and rise in a price history, each a button that sets the scenario to it. */
export function Swings({ points, move, change }: { points: readonly (readonly [number, number])[]; move: number; change: (x: number) => void }) {
  const history = swings(points);
  if (history.length === 0) return null;
  return <section className="swings" aria-label="Recent price moves">
    <h3>What if a recent move repeats?</h3>
    <p className="muted">The largest fall and rise in the last 30 days of daily price samples. Try the nearest whole percent at expiry. The same move could take longer or never happen.</p>
    <div className="pair">{history.map(({ move: swing, from, to }) => {
      const rounded = Math.round(swing);
      const inRange = Math.abs(rounded) <= 100;
      return <button className="quiet" key={from + ":" + to} aria-pressed={inRange && rounded === move} disabled={!inRange} onClick={() => change(rounded)}>
        <span>{day.format(from)} – {day.format(to)}</span>
        <strong>{swing > 0 ? "+" : ""}{swing.toFixed(2)}%</strong>
        <span>{inRange ? "Try " + (rounded > 0 ? "+" : "") + rounded + "%" : "Outside slider range"}</span>
      </button>;
    })}</div>
  </section>;
}

/** The sentence under every price the service posted. */
export function Posted({ age }: { age: number }) {
  return <>posted {Math.max(age, 0)} s ago by the service; the source quote can be up to 2 minutes old</>;
}

/**
 * The calculator on the explainer page. Volatility is the figure the
 * service last posted to the board in the rollup; the slider substitutes
 * the reader's own.
 */
export function Compare() {
  const { data: rollup, error } = useRollup(null);
  const now = useNow(rollup);
  const [asset, setAsset] = useState<AssetInfo["symbol"]>("SOL");
  const [custom, setCustom] = useState<number | null>(null);
  const [days, setDays] = useState(30);
  const [buffer, setBuffer] = useState(1000);
  const [move, setMove] = useState(-20);
  const chart = useChart(asset);
  // The exit spread is a figure of the program's config on Solana.
  const spread = useBase(null).data?.config?.exitSpreadBps;
  const index = BUFFER_CONFIG.assets.find(a => a.symbol === asset)?.index ?? 0;
  const entry = error ? undefined : rollup?.board?.assets[index];
  const posted = entry && entry.volBps > 0 ? entry.volBps : null;
  const price = freshPrice(entry, now) ? entry : null;
  const vol = custom ?? (posted === null ? null : posted / 100);
  const cap = vol ? modelCap(vol / 100, days, buffer) : 0;
  return <>
  <div className="desk">
    <section className="card wide">
      <h2>Example: compare a $100 position at the model’s cap</h2>
      <p className="muted">This chart uses the cap the model below works out, not the cap on sale. The cap you can buy at is on the Buy pages and is the one that counts.</p>
      {vol === null ? <p className="empty" role="status">{rollup || error ? "No volatility is posted on the board right now. Set it with the slider to explore a scenario." : "Reading the board…"}</p> :
      cap ? <Scenario symbol={asset} strike={price ? Number(price.price) : undefined} buffer={buffer} cap={cap} amount={100_000_000n} move={move} change={setMove} /> :
        <p role="status" className="empty">The modeled cap is below 2%. No quote is available for these conditions. Try a longer term or a smaller buffer.</p>}
      {cap > 0 && <Swings points={chart} move={move} change={setMove} />}
      {cap > 0 && chart.length > 1 && <Attribution />}
    </section>
    <section className="card">
      <h2>Model assumptions</h2>
      {price && <p className="muted">{asset} · ${usd(price.price)}, <Posted age={now - Number(price.publishTime)} /></p>}
      {posted !== null && <p className="muted">Volatility on the board {pct(posted)}</p>}
      <label>Example underlying<select value={asset} onChange={e => {
        setAsset(e.target.value as typeof asset);
        setCustom(null);
      }}>{BUFFER_CONFIG.assets.map(a => <option key={a.symbol}>{a.symbol}</option>)}</select></label>
      <div className="pair">
        <label>Term<select value={days} onChange={e => setDays(Number(e.target.value))}>{[7,30].map(n => <option key={n} value={n}>{n} days</option>)}</select></label>
        <label>Buffer<select value={buffer} onChange={e => setBuffer(Number(e.target.value))}>{[500,1000,2000].map(n => <option key={n} value={n}>{pct(n)}</option>)}</select></label>
      </div>
      <label>Annual volatility · {vol === null ? "Set manually" : vol + "%"}{custom !== null && " (scenario)"}<input type="range" value={vol ?? 10} step="0.01" min="10" max={Math.max(150, Math.ceil((posted ?? 0) / 100))} onChange={e => setCustom(e.target.valueAsNumber)} /></label>
      {custom !== null && posted !== null && <button className="quiet" onClick={() => setCustom(null)}>Use the board’s volatility</button>}
      <div className="row">Modeled cap, after the reserve and the volatility margin<strong style={{ whiteSpace: "nowrap" }}>{cap ? "+" + pct(cap) : "Unavailable"}</strong></div>
      <p className="muted">Only 30 days with a 10% buffer on SOL or a 5% buffer on bitcoin is sold. The other terms and buffers are here for comparison.</p>
      <p className="muted">The model assumes zero drift and reserves 0.45% before testing a range of volatility. The board’s volatility is the service’s estimate, posted with each price. Changing the slider substitutes your own assumption. The caps on sale are priced by the service and can differ from this figure.</p>
      {(price || posted !== null) && <Attribution />}
    </section>
  </div>
  {cap > 0 && <section className="card wide">
    <h2>Example: what you get back on $100 at expiry</h2>
    <p>{asset} · {days} days · {pct(buffer)} buffer · {pct(cap)} cap</p>
    <table aria-label="Payouts for the selected terms">
      <thead>
        <tr><th scope="col">At expiry</th><th scope="col">Holding {asset}</th><th scope="col">With Buffer</th></tr>
      </thead>
      <tbody>
        {[30, 5, -8, -25].map(change => (
          <tr key={change}>
            <th scope="row">{change > 0 ? "+" : ""}{change}%</th>
            <td className="num">${100 + change}.00</td>
            <td className="num">${usd(payoffAtoms(BigInt(100 + change), 100n, 100_000_000n, buffer, cap))}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <p className="muted">The cap limits your gains in exchange for the buffer. {pricingNote(spread)}</p>
  </section>}
  </>;
}
