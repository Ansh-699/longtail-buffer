"use client";

import { CONSTANTS, poolNav } from "@/clients/buffer/src/index.ts";
import { Attribution, Card, Shell, utc } from "@/components/ui.tsx";
import { Coin } from "@/components/coin.tsx";
import { usePractice } from "@/components/practice-provider.tsx";
import { balances, initial, practiceAssets, terms } from "@/features/buffer/practice.ts";
import { BUFFER_CONFIG, configured } from "@/features/buffer/config.ts";
import { DAY, freshPoolMark, pct, usd } from "@/features/buffer/model.ts";
import { useNow, usePolled, useRollup } from "@/features/buffer/use-buffer.ts";

const STATES = ["free", "open", "sampling", "settled", "returned"];

export default function Status() {
  if (!configured()) return <PracticeStatus />;
  return <Live />;
}

function Live() {
  const { data: rollup, error } = useRollup(null);
  const now = useNow(rollup);
  const service = usePolled<Record<string, unknown> | null>(
    async () => {
      const response = await fetch(BUFFER_CONFIG.statusUrl, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw Error("Service unavailable");
      return response.json();
    },
    10_000,
    BUFFER_CONFIG.statusUrl, !!BUFFER_CONFIG.statusUrl,
  );
  const board = rollup?.board ?? null;
  const listed = (rollup?.table?.series ?? []).map((series, slot) => ({ series, slot })).filter(({ series }) => series.state !== CONSTANTS.SERIES_FREE);
  const nav = rollup?.pool && board && !error && freshPoolMark(rollup.pool, board, now) ? poolNav(rollup.pool, board) : null;

  return (
    <Shell>
      <div className="intro"><h1>Market status</h1><p>Latest prices, series and pool capacity on {BUFFER_CONFIG.cluster}.</p></div>
      <Card title="Prices on the board" wide>
        {error && <p className="error">{error}</p>}
        <div className="scroll"><table>
          <thead>
            <tr>
              <th>Asset</th>
              <th>Price</th>
              <th>Age</th>
              <th>Volatility</th>
              <th>Posts</th>
            </tr>
          </thead>
          <tbody>
            {BUFFER_CONFIG.assets.map((asset) => {
              const entry = board?.assets[asset.index];
              const age = entry && entry.price > 0n ? now - Number(entry.publishTime) : null;
              return (
                <tr key={asset.symbol}>
                  <td>{asset.symbol}</td>
                  <td className="num">{entry && entry.price > 0n ? `$${usd(entry.price)}` : "none"}</td>
                  <td className={age !== null && Math.abs(age) <= CONSTANTS.MAX_PRICE_AGE ? "num" : "num error"}>{age === null ? "-" : `${age} s`}</td>
                  <td className="num">{entry ? pct(entry.volBps) : "-"}</td>
                  <td className="num">{entry ? entry.sequence.toString() : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
        <p className="muted">A price older than {CONSTANTS.MAX_PRICE_AGE} seconds cannot be bought on.</p>
        <Attribution />
      </Card>
      <Card title="Series" wide>
        <div className="scroll"><table>
          <thead>
            <tr>
              <th>Slot</th>
              <th>Asset</th>
              <th>State</th>
              <th>Expires in</th>
              <th>Caps (5 / 10 / 20% buffer)</th>
              <th>Open</th>
              <th>Fixing</th>
            </tr>
          </thead>
          <tbody>
            {listed.map(({ series, slot }) => {
              const quote = board?.quotes[slot];
              const ours = quote && quote.seriesId === series.id ? quote : null;
              return (
                <tr key={slot}>
                  <td className="num">{slot}</td>
                  <td>{BUFFER_CONFIG.assets.find((a) => a.index === series.asset)?.symbol ?? series.asset}</td>
                  <td>{STATES[series.state] ?? series.state}</td>
                  <td className="num">{((Number(series.expiry) - now) / DAY).toFixed(2)} d</td>
                  <td className="num">{ours ? ours.capBps.map((cap) => (cap ? pct(cap) : "-")).join(" / ") : "-"}</td>
                  <td className="num">
                    ${usd(series.openNotional)} of ${usd(series.maxNotional)}
                  </td>
                  <td className="num">{ours ? `${ours.fixN} / ${CONSTANTS.MIN_SAMPLES}${ours.settlePrice > 0n ? ` at $${usd(ours.settlePrice)}` : ""}` : "-"}</td>
                </tr>
              );
            })}
            {listed.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No series listed.
                </td>
              </tr>
            )}
          </tbody>
        </table></div>
        <Attribution />
      </Card>
      <Card title="Pool">
        <div className="row">
          <span className="muted">Value</span>
          <span className="num">{nav ? `$${usd(nav.nav)}` : "-"}</span>
        </div>
        <div className="row">
          <span className="muted">Set aside</span>
          <span className="num">{rollup?.pool ? `$${usd(rollup.pool.locked)}` : "-"}</span>
        </div>
        <div className="row">
          <span className="muted">Mark age</span>
          <span className="num">{board && board.markTime > 0n ? `${now - Number(board.markTime)} s` : "-"}</span>
        </div>
        <Attribution />
      </Card>
      {service.error && <p role="alert">Service diagnostics are unavailable.</p>}
      {!service.error && service.data && (
        <Card title="Service" wide>
          <details><summary>View service readings</summary><pre style={{ margin: 0, overflow: "auto", fontSize: "0.8rem" }}>{JSON.stringify(service.data, null, 2)}</pre></details>
          <Attribution />
        </Card>
      )}
    </Shell>
  );
}

function PracticeStatus() {
  const { state, market, loading } = usePractice()!;
  const { locked, escrow, available } = balances(state, market);
  const total = state.cash + state.wallet + escrow + state.pool;
  const balanced = total === initial.cash + initial.wallet + initial.pool;
  const funds = [
    ["Wallet", state.wallet], ["Available cash", state.cash], ["Buyer principal held", escrow],
    ["Pool reserves for gains", locked], ["Unreserved pool cash", available],
  ] as const;
  return <Shell>
    <div className="intro"><h1>Practice status</h1><p>Check where each test dollar went. These figures update as you use this tab.</p></div>
    <div className="desk">
      <Card title="Capital check" wide>
        <div className="row"><strong className="headline">${usd(total)}</strong>
          <span role="status" className={balanced ? "pill" : "error"}>{balanced ? "Balanced" : "Mismatch"}</span></div>
        <div className="funds" aria-hidden="true">
          {funds.map(([label, value]) => <i key={label} style={{flexGrow:Number(value)/Number(total)}} />)}
        </div>
        <div className="allocations">
          {funds.map(([label, value]) => <div key={label} className="row entry"><span>{label}</span><strong>${usd(value)}</strong></div>)}
        </div>
        <p className="muted">The starting total includes $10,000 in the pool and $1,000 each in your wallet and account. Payouts move cash between them.</p>
      </Card>
      <div className="stack">
        <Card title="Position limits">
          <div className="row">Open positions<strong>{state.open.length} / {CONSTANTS.MAX_POSITIONS}</strong></div>
          <div className="row">Exit requests<strong>{state.open.filter(p => p.exiting).length}</strong></div>
          <div className="row">Pool utilization<strong>{pct(Number(locked * 10000n / state.pool))} / 80%</strong></div>
        </Card>
        <Card title="30-day model quotes">
          {practiceAssets.map(({symbol, name}) => {
            const tick = market[symbol];
            const {buffer, cap} = terms(symbol, tick);
            return <div key={symbol}>
              <div className="row"><strong className="asset"><Coin symbol={symbol}/>{symbol === "TSLA" ? name : symbol}</strong>
                <strong>{tick ? "$" + usd(tick.price) : "—"}</strong></div>
              <p className="muted">{tick ? <>{utc(tick.asOf)} · {pct(tick.volBps)} annualized volatility<br/>{pct(buffer)} buffer · {cap ? pct(cap) + " cap" : "No offer"}</> : loading ? "Fetching prices…" : "Quote unavailable"}</p>
            </div>;
          })}
          <p className="muted">Spot prices older than three minutes are excluded. Each cap uses 30 days of hourly prices.</p>
          <Attribution onchain={false} />
        </Card>
      </div>
    </div>
  </Shell>;
}
