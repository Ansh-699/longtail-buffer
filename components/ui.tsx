"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { usePractice } from "./practice-provider.tsx";
import { cashDue } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { configured, explorerTx } from "@/features/buffer/config.ts";
import { practiceAssets } from "@/features/buffer/practice.ts";
import { usd } from "@/features/buffer/model.ts";
import type { Base, Rollup } from "@/features/buffer/chain.ts";
import type { Activity } from "@/features/buffer/use-buffer.ts";

const NAV = [
  ["/", "Buy"],
  ["/positions", "Positions"],
  ["/earn", "Earn"],
  ["/how", "How it works"],
  ["/status", "Status"],
] as const;

/** Cash the viewer can spend in the rollup, or `null` before their account is read. */
export function cashOf(rollup: Rollup | null, base: Base | null): bigint | null {
  if (!base?.receipt) return null;
  if (!rollup?.user || !rollup.ticket) return null;
  return cashDue(rollup.user, base.receipt, rollup.ticket);
}

export function Shell({ children, cash }: { children: React.ReactNode; cash?: bigint | null }) {
  const path = usePathname();
  const account = useAccount();
  const practice = usePractice();
  return (
    <>
      <header className="top">
        <Link href="/" className="brand">
          <svg aria-hidden="true" width="36" height="38" viewBox="0 0 36 38">
            <defs>
              <linearGradient id="jade" x1="0" x2=".95" y1="0" y2=".5"><stop stopColor="#82ead0"/><stop offset="1" stopColor="#10b298"/></linearGradient>
              <path id="slab" d="M3 8Q1 9.2 3 10.5L16 17Q18 18 20 17L33 10.5Q35 9.2 33 8L20 1.5Q18 .5 16 1.5Z"/>
            </defs>
            <use href="#slab" y="17" fill="#083a39"/>
            <use href="#slab" y="9" fill="#08796c"/>
            <use href="#slab" y="1" fill="url(#jade)"/>
          </svg>
          Buffer
        </Link>
        <nav>
          {NAV.map(([href, label]) => (
            <Link key={href} href={href} aria-current={(href === "/" ? path === "/" || path.startsWith("/buy") : path.startsWith(href)) ? "page" : undefined}>
              {label}
            </Link>
          ))}
        </nav>
        <div className="who">
          {!configured() ? <Link className="balance" href="/positions">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M19 7V4a1 1 0 0 0-1-1L5 5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1H3"/>
              <path d="M21 11h-5a2.5 2.5 0 0 0 0 5h5"/>
            </svg>
            Practice · ${usd(practice?.state.cash ?? 0n)}
          </Link> : account.authenticated ? (
            <>
              {cash !== null && cash !== undefined && <span className="num">${usd(cash)}</span>}
              <button className="quiet" onClick={() => void account.logout()} title={account.label ?? undefined}>
                Sign out
              </button>
            </>
          ) : (
            <button onClick={account.login} disabled={!account.ready || !process.env.NEXT_PUBLIC_PRIVY_APP_ID}>
              Sign in
            </button>
          )}
        </div>
      </header>
      <main className={path === "/" ? "home" : undefined}>
        {!configured() && path !== "/" && (
          <PracticeNotice />
        )}
        {configured() && account.authenticated && account.ready && !account.address && (
          <p role="status" className="notice">Waiting for the embedded Solana wallet. Transfers and orders are unavailable until it connects.</p>
        )}
        {practice?.error && <p className="error" role="alert">{practice.error}</p>}
        {children}
      </main>
      <footer>
        <Attribution />
        <span>{configured() ? "Test environment · Capital is at risk." : "Practice · Simulated balances"}</span>
      </footer>
    </>
  );
}

export function PracticeNotice() {
  const { market, loading, refresh } = usePractice()!;
  const stamp = Math.min(...practiceAssets.map(({symbol}) => market[symbol]?.asOf ?? Infinity));
  const missing = practiceAssets.filter(({symbol}) => !market[symbol]).map(({symbol}) => symbol);
  return <div className="marketNotice">
    <p className="notice">Practice mode. Balances and payouts are simulated.</p>
    <p className="attribution" role="status">
      <a href={COINGECKO_API_URL} target="_blank" rel="noreferrer">Data by CoinGecko API</a> ·{" "}
      {loading ? "Fetching prices…" : Number.isFinite(stamp) && <>As of {utc(stamp)}</>}
      {!loading && missing.length > 0 && <> {missing.join(", ")} price unavailable or stale. <button className="retry" onClick={refresh}>Retry</button></>}
    </p>
  </div>;
}

export function utc(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(11, 19) + " UTC";
}

/** The CoinGecko API page and the GeckoTerminal site, as the attribution links them. */
export const COINGECKO_API_URL = "https://www.coingecko.com/en/api";
export const GECKOTERMINAL_URL = "https://www.geckoterminal.com";

/**
 * Where the market data comes from, on every page (in the footer) and on
 * every card or chart that shows it. Prices can come from CoinGecko's
 * onchain (GeckoTerminal) endpoints when the service cross-checks them, so
 * both lines are shown unless `onchain` is false.
 * `features/buffer/attribution.test.ts` fails if a page that shows the data
 * lacks it.
 */
export function Attribution({ onchain = true }: { onchain?: boolean }) {
  return (
    <p className="attribution">
      <a href={COINGECKO_API_URL} target="_blank" rel="noreferrer">
        Data by CoinGecko API
      </a>
      {onchain && (
        <>
          {" · "}
          <a href={GECKOTERMINAL_URL} target="_blank" rel="noreferrer">
            On-chain data provided by GeckoTerminal
          </a>
        </>
      )}
    </p>
  );
}

export function Card({ title, children, wide }: { title?: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <section className={wide ? "card wide" : "card"}>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

/** A row of mutually exclusive choices. */
export function Choice<T extends string | number>({ label, options, value, onChange }: { label: string; options: readonly { value: T; label: string; disabled?: boolean }[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="choice" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button key={String(option.value)} role="radio" aria-checked={option.value === value} disabled={option.disabled} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** What happened to the last few transactions. */
export function ActivityLog({ log }: { log: readonly Activity[] }) {
  if (log.length === 0) return null;
  return (
    <ul className="activity" aria-live="polite">
      {log.slice(0, 4).map((entry) => (
        <li key={entry.id} data-status={entry.status}>
          <span>
            {entry.label}
            {entry.status === "pending" ? "…" : entry.status === "ok" ? ` done${entry.ms ? ` in ${entry.ms} ms` : ""}` : " failed"}
          </span>
          {entry.error && <span className="error">{entry.error}</span>}
          {entry.signature && (
            <a href={explorerTx(entry.signature, entry.layer === "Rollup")} target="_blank" rel="noreferrer">
              View
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

/** A price history as a line: `points` are `[unix ms, price]`. */
export function Sparkline({ points }: { points: readonly (readonly [number, number])[] }) {
  if (points.length < 2) return <svg className="spark" viewBox="0 0 100 28" aria-hidden="true" />;
  const prices = points.map(([, price]) => price);
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  const span = high - low || 1;
  const path = prices.map((price, i) => `${i === 0 ? "M" : "L"}${((i / (prices.length - 1)) * 100).toFixed(2)},${(26 - ((price - low) / span) * 24).toFixed(2)}`).join(" ");
  return (
    <svg className="spark" viewBox="0 0 100 28" preserveAspectRatio="none" role="img" aria-label="Price over the last 30 days">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
