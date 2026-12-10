"use client";

import { CONSTANTS, poolNav } from "@/clients/buffer/src/index.ts";
import { Attribution, Card, Shell } from "@/components/ui.tsx";
import { BUFFER_CONFIG } from "@/features/buffer/config.ts";
import { DAY, pct, usd } from "@/features/buffer/model.ts";
import { useNow, usePolled, useRollup } from "@/features/buffer/use-buffer.ts";

const STATES = ["free", "open", "sampling", "settled", "returned"];

export default function Status() {
  const { data: rollup, error } = useRollup(null);
  const now = useNow();
  const service = usePolled<Record<string, unknown> | null>(
    async () => (BUFFER_CONFIG.statusUrl ? ((await (await fetch(BUFFER_CONFIG.statusUrl)).json()) as Record<string, unknown>) : null),
    10_000,
    BUFFER_CONFIG.statusUrl,
  );
  const board = rollup?.board ?? null;
  const listed = (rollup?.table?.series ?? []).map((series, slot) => ({ series, slot })).filter(({ series }) => series.state !== CONSTANTS.SERIES_FREE);
  const nav = rollup?.pool && board ? poolNav(rollup.pool, board) : null;

  return (
    <Shell>
      <Card title="Prices on the board" wide>
        {error && <p className="error">{error}</p>}
        <table>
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
                  <td className={age !== null && age <= CONSTANTS.MAX_PRICE_AGE ? "num" : "num error"}>{age === null ? "-" : `${age} s`}</td>
                  <td className="num">{entry ? pct(entry.volBps) : "-"}</td>
                  <td className="num">{entry ? entry.sequence.toString() : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="muted">A price older than {CONSTANTS.MAX_PRICE_AGE} seconds cannot be bought on.</p>
        <Attribution />
      </Card>
      <Card title="Series" wide>
        <table>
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
        </table>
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
      {service.data && (
        <Card title="Service" wide>
          <pre style={{ margin: 0, overflow: "auto", fontSize: "0.8rem" }}>{JSON.stringify(service.data, null, 2)}</pre>
          <Attribution />
        </Card>
      )}
    </Shell>
  );
}
