"use client";

import { CONSTANTS, poolNav } from "@/clients/buffer/src/index.ts";
import { useService } from "@/components/service-provider.tsx";
import { Attribution, Card, Shell, utcDay } from "@/components/ui.tsx";
import { BUFFER_CONFIG, TOKEN } from "@/features/buffer/config.ts";
import { DAY, freshPoolMark, pct, seriesState, tokens, usd } from "@/features/buffer/model.ts";
import { useNow, useRollup } from "@/features/buffer/use-buffer.ts";

export default function Status() {
  const { data: rollup, error } = useRollup(null);
  const now = useNow(rollup);
  const service = useService();
  const payer = service.status?.feePayer ?? null;
  const plan = service.checkpoint;
  const board = rollup?.board ?? null;
  const listed = (rollup?.table?.series ?? []).map((series, slot) => ({ series, slot })).filter(({ series }) => series.state !== CONSTANTS.SERIES_FREE);
  const nav = rollup?.pool && board && !error && freshPoolMark(rollup.pool, board, now) ? poolNav(rollup.pool, board) : null;

  return (
    <Shell>
      <div className="intro"><h1>Market status</h1><p>Prices, series and pool capacity as the rollup holds them on Solana {BUFFER_CONFIG.cluster}.</p></div>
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
        <p className="muted">Age is the time since the service posted the price; the source quote can be up to 2 minutes old. A price posted more than {CONSTANTS.MAX_PRICE_AGE} seconds ago cannot be bought on.</p>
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
              <th>Model-priced caps (5 / 10 / 20% buffer)</th>
              <th>Bought, of the most ({TOKEN})</th>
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
                  <td>{seriesState(series, now)}</td>
                  <td className="num">{((Number(series.expiry) - now) / DAY).toFixed(2)} d</td>
                  <td className="num">{ours ? ours.capBps.map((cap) => (cap ? pct(cap) : "-")).join(" / ") : "-"}</td>
                  <td className="num">
                    {usd(series.openNotional)} of {usd(series.maxNotional)}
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
        <p className="muted">A series can be bought from its listing at 16:05 UTC until 16:00 UTC the next day. “Buying closed” means its positions run on to expiry and nothing new can be bought in it.</p>
        <Attribution />
      </Card>
      <Card title="Pool">
        <div className="row">
          <span className="muted">Value (model-priced)</span>
          <span className="num">{nav ? tokens(nav.nav) : "-"}</span>
        </div>
        <div className="row">
          <span className="muted">Set aside</span>
          <span className="num">{rollup?.pool ? tokens(rollup.pool.locked) : "-"}</span>
        </div>
        <div className="row">
          <span className="muted">Mark age</span>
          <span className="num">{board && board.markTime > 0n ? `${now - Number(board.markTime)} s` : "-"}</span>
        </div>
        <Attribution />
      </Card>
      <Card title="Service">
        {!service.status && <p role={service.down ? "alert" : "status"}>{service.down ? "The price service is not responding." : "Asking the price service…"}</p>}
        {service.status && (
          <>
            <div className="row">
              <span className="muted">Last price post landed</span>
              <span className={service.down ? "num error" : "num"}>{service.landedAt !== null && service.now !== null ? `${Math.max(service.now - service.landedAt, 0)} s ago` : "never"}</span>
            </div>
            <div className="row">
              <span className="muted">Fee account in the rollup</span>
              <span className={payer?.paused ? "num error" : "num"}>
                {!payer ? "-" : payer.paused ? `unfunded, ${payer.shortLamports ?? 0} lamports short` : `${((payer.rollupLamports ?? 0) / 1e9).toFixed(4)} SOL`}
              </span>
            </div>
            <div className="row">
              <span className="muted">Last checkpoint finished</span>
              <span className="num">{plan?.finishedAt ? utcDay(plan.finishedAt) : "-"}</span>
            </div>
            <div className="row">
              <span className="muted">Next checkpoint may run from</span>
              <span className="num">{plan?.nextEarliestAt ? utcDay(plan.nextEarliestAt) : "-"}</span>
            </div>
            <div className="row">
              <span className="muted">Routine checkpoint due</span>
              <span className="num">{plan?.nextRoutineAt ? utcDay(plan.nextRoutineAt) : "-"}</span>
            </div>
            <details><summary>View service readings</summary><pre style={{ margin: 0, overflow: "auto", fontSize: "0.8rem" }}>{JSON.stringify(service.status, null, 2)}</pre></details>
          </>
        )}
        <Attribution />
      </Card>
    </Shell>
  );
}
