"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { usePractice } from "./practice-provider.tsx";
import { cashDue } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { configured, explorerTx } from "@/features/buffer/config.ts";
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
          <svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="M2 10 16 3l14 7-14 7z" fill="currentColor"/><path d="m3 16 13 6.5L29 16M3 22l13 6.5L29 22" stroke="currentColor" strokeWidth="3.5" strokeLinejoin="round"/></svg>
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
          {!configured() ? <Link className="balance" href="/positions">Practice · ${usd(practice?.state.cash ?? 0n)}</Link> : account.authenticated ? (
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
      <main>
        {!configured() && (
          <p className="notice" role="status">
            Practice mode. All amounts are simulated. No wallet or real funds are used.
          </p>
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
