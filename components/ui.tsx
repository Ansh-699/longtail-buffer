"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cashDue } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { DOWN_NOTICE, PAUSED_NOTICE, useOnchain, useService } from "@/components/service-provider.tsx";
import { NETWORK_NOTICE, WALLET_NEEDS, explorerTx } from "@/features/buffer/config.ts";
import { sponsoredLine, tokens } from "@/features/buffer/model.ts";
import type { Base, Rollup } from "@/features/buffer/chain.ts";
import { useSponsor, type Activity } from "@/features/buffer/use-buffer.ts";

const NAV = [
  ["/", "Buy"],
  ["/positions", "Positions"],
  ["/earn", "Earn"],
  ["/how", "How it works"],
  ["/status", "Status"],
  ["/docs", "Docs"],
] as const;

/** An address as its first and last four characters. */
export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** Cash the viewer can spend in the rollup, or `null` before their account is read. */
export function cashOf(rollup: Rollup | null, base: Base | null): bigint | null {
  if (!base?.receipt) return null;
  if (!rollup?.user || !rollup.ticket) return null;
  return cashDue(rollup.user, base.receipt, rollup.ticket);
}

export function Shell({ children, cash }: { children: React.ReactNode; cash?: bigint | null }) {
  const path = usePathname();
  const account = useAccount();
  const service = useService();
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
          {account.authenticated ? (
            <>
              {cash !== null && cash !== undefined && <span className="num cash">{tokens(cash)}</span>}
              {account.address && <span className="pill num" title={account.address}>{shortAddress(account.address)}</span>}
              <button className="quiet" onClick={() => void account.logout()} title={account.label ?? undefined}>
                Disconnect
              </button>
            </>
          ) : (
            <button onClick={account.login} disabled={!account.ready}>
              Connect wallet
            </button>
          )}
        </div>
      </header>
      <main className={path === "/" ? "home" : undefined}>
        <p className="notice">{NETWORK_NOTICE}</p>
        {service.paused && <p role="alert" className="banner">{PAUSED_NOTICE}</p>}
        {service.down && <p role="alert" className="banner">{DOWN_NOTICE}. Nothing can be bought until it posts prices again.</p>}
        {account.kind === "privy" && account.ready && !account.address && (
          <p role="status" className="notice">Waiting for the embedded Solana wallet. Transfers and orders are unavailable until it connects.</p>
        )}
        {children}
      </main>
      <footer>
        <Attribution />
        <span>{NETWORK_NOTICE}</span>
      </footer>
    </>
  );
}

export function utc(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(11, 19) + " UTC";
}

/** A moment with its day: `2026-12-14 16:05 UTC`. */
export function utcDay(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** The CoinGecko API page and the GeckoTerminal site, as the attribution links them. */
export const COINGECKO_API_URL = "https://www.coingecko.com/en/api";
export const GECKOTERMINAL_URL = "https://www.geckoterminal.com";

/**
 * Where the market data comes from, on every page (in the footer) and on
 * every card or chart that shows it: CoinGecko's API. GeckoTerminal is
 * credited beside it only while the service reports an on-chain price,
 * which it reads from CoinGecko's on-chain endpoints when `ONCHAIN_TOKEN_*`
 * is set. The hosted service sets none, so the hosted pages show no
 * GeckoTerminal data and do not credit it.
 * `features/buffer/attribution.test.ts` fails if a page that shows the data
 * lacks the CoinGecko line.
 */
export function Attribution() {
  const onchain = useOnchain();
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

/**
 * What a visitor needs and how many sponsored accounts are left today, said
 * on the page before "Connect wallet" is pressed and before anything is
 * signed. Nothing is shown to a connected wallet.
 */
export function Needs() {
  const account = useAccount();
  const left = sponsoredLine(useSponsor()?.opensLeftToday);
  if (account.authenticated) return null;
  return (
    <p className="needs">
      {WALLET_NEEDS}
      {left && ` ${left}`}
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
