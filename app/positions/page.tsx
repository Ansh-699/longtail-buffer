"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

import { CONSTANTS, unpaid, type Position } from "@/clients/buffer/src/index.ts";
import { useAccount } from "@/components/app-providers.tsx";
import { useService, type Service } from "@/components/service-provider.tsx";
import { ActivityLog, Attribution, Card, Choice, Needs, Shell, cashOf, utc, utcDay } from "@/components/ui.tsx";
import { BUFFER_CONFIG, TOKEN, explorerTx } from "@/features/buffer/config.ts";
import { closeBlocked, exitFloor, exitNote, parseUsd, pct, positionView, sponsoredLine, timeLeft, tokens, usd, type PositionView } from "@/features/buffer/model.ts";
import { useActions, useActivity, useBase, useNow, useRollup, useSponsor } from "@/features/buffer/use-buffer.ts";

const PHASE: Record<PositionView["phase"], string> = {
  open: "",
  fixing: "The settlement price is being sampled.",
  settling: "Expired. Settlement is pending. If too few prices were sampled, the program can return your principal after 24 hours.",
  settled: "The fixing is in. The payout is added to your cash when the service settles the position.",
  returned: "The settlement price could not be sampled. Your full amount is being returned.",
};

/** The faucet tops a wallet up to this much test USDC. */
const GRANT = 1_000_000_000n;

/** A position that left the account while this tab was watching. Kept in memory only: a reload forgets it. */
interface Closed {
  key: string;
  title: string;
  detail: string;
}
const justClosed = new Map<string, Closed[]>();
const keyOf = (position: Position, index: number) => `${index}:${position.seriesId}:${position.expiry}:${position.notional}`;

/** When a checkpoint can next run, from the service's own schedule. */
function checkpointHint(service: Service): string | null {
  const plan = service.checkpoint;
  if (!plan || service.now === null || plan.nextEarliestAt === undefined) return null;
  const wait = plan.nextEarliestAt - service.now;
  const earliest = wait <= 0 ? "may run now" : `may run from ${utc(plan.nextEarliestAt)}, ${timeLeft(wait)} from now`;
  const routine = plan.nextRoutineAt !== undefined && plan.nextRoutineAt > service.now ? ` The routine one is due at ${utc(plan.nextRoutineAt)}.` : "";
  return `The next checkpoint ${earliest}.${routine}`;
}

export default function Positions() {
  const account = useAccount();
  const service = useService();
  const { data: rollup, error: rollupError, refresh: refreshRollup } = useRollup(account.address);
  const { data: base, error: baseError, refresh: refreshBase } = useBase(account.address);
  const activity = useActivity(account.address);
  const sponsorship = useSponsor();
  const sponsor = sponsorship?.relayer ?? null;
  const now = useNow(rollup);
  const actions = useActions(account.signer, account.getToken, base, () => {
    refreshRollup();
    refreshBase();
    activity.refresh();
  });
  const [transfer, setTransfer] = useState("");
  const [direction, setDirection] = useState<"deposit" | "withdraw">("deposit");
  const [grant, setGrant] = useState({ pending: false, error: "", signature: "" });
  const [, setClosedCount] = useState(0);
  const deposit = direction === "deposit";

  async function faucet() {
    if (!account.address || grant.pending) return;
    setGrant({ pending: true, error: "", signature: "" });
    try {
      const response = await fetch("/api/faucet", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner: account.address }),
      });
      const { signature, error } = await response.json();
      if (!response.ok || !signature) throw Error(error || "Faucet unavailable.");
      setGrant({ pending: false, error: "", signature });
      refreshBase();
    } catch (error) {
      setGrant({ pending: false, error: error instanceof Error ? error.message : "Faucet unavailable.", signature: "" });
    }
  }

  // Notice a position leaving the account (an exit filled, a settlement
  // paid) and say what the chain says became of it.
  const watched = useRef<{ owner: string; open: Map<string, { position: Position; index: number }> } | null>(null);
  useEffect(() => {
    const owner = account.address;
    const user = rollup?.user;
    if (!owner || !user || user.owner !== owner) return;
    const open = new Map<string, { position: Position; index: number }>();
    user.positions.forEach((position, index) => {
      if (position.state !== CONSTANTS.POSITION_EMPTY) open.set(keyOf(position, index), { position, index });
    });
    const before = watched.current;
    watched.current = { owner, open };
    if (!before || before.owner !== owner) return;
    const gone = [...before.open].filter(([key]) => !open.has(key));
    if (gone.length === 0) return;
    const rows = gone.map(([key, { position, index }]): Closed => {
      const view = positionView(position, index, rollup.table, rollup.board, now);
      const symbol = BUFFER_CONFIG.assets.find((a) => a.index === view?.asset)?.symbol ?? "Position";
      const detail = view?.settled
        ? `Fixing $${usd(view.settled.price)} · paid ${tokens(view.settled.payout)}`
        : view?.phase === "returned"
          ? `No fixing · returned ${tokens(position.notional)}`
          : position.state === CONSTANTS.POSITION_EXIT_REQUESTED
            ? `Exit filled for at least ${tokens(position.minOut)}`
            : "Closed";
      return { key, title: `${symbol} · ${tokens(position.notional)}`, detail };
    });
    justClosed.set(owner, [...rows, ...(justClosed.get(owner) ?? [])].slice(0, 8));
    setClosedCount((count) => count + 1);
  }, [account.address, rollup, now]);

  const cash = cashOf(rollup, base);
  const views = (rollup?.user?.positions ?? []).map((p, i) => positionView(p, i, rollup?.table ?? null, rollup?.board ?? null, now)).filter((v) => v !== null);
  const closed = account.address ? justClosed.get(account.address) ?? [] : [];
  const spread = base?.config?.exitSpreadBps ?? 0;
  const fee = base?.config?.withdrawFee ?? 0n;
  const pending = base?.receipt && rollup?.ticket ? unpaid(base.receipt, rollup.ticket) : 0n;
  const amount = parseUsd(transfer);
  const released = !!base?.released;
  const missingDestination = !!account.address && !!base?.receipt && !base.payoutReady;
  const paused = !!(base?.config && base.config.pause & (deposit ? CONSTANTS.PAUSE_DEPOSITS : CONSTANTS.PAUSE_WITHDRAWALS));
  const current = !!account.address && !!base?.config && !baseError && !rollupError;
  // A first deposit opens the account, which the sponsor pays for only with at least MIN_NOTIONAL (20 of the token).
  const firstTooSmall = deposit && !!base && !base.receipt && amount !== null && amount > 0n && amount < CONSTANTS.MIN_NOTIONAL;
  // Opening an account is what the sponsor counts per UTC day. Said beside the control, before anything is signed.
  const opening = deposit && !!base && !base.receipt;
  const opensLeft = sponsorship?.opensLeftToday ?? null;
  const noneLeft = opening && opensLeft === 0;
  const valid = current && !paused && !released && !service.paused && !firstTooSmall && !noneLeft && base?.payoutReady && amount !== null && amount > 0n &&
    (deposit ? amount <= base.usdc : cash !== null && amount + fee <= cash);
  // The sponsor closes only an account whose rent comes back to it. Asked before the account leaves the rollup.
  const closeReason = !base?.receipt ? "There is no account to close."
    : sponsor === null ? "Waiting for the sponsor’s address."
    : sponsor !== base.receipt.payer ? "This site’s sponsor did not pay the rent of this account, so it cannot be closed from here."
    : released ? null : closeBlocked(rollup?.user ?? null, base.receipt, rollup?.ticket ?? null, cash);
  const hint = checkpointHint(service);

  return (
    <Shell cash={cash}>
      <div className="intro"><h1>Your positions</h1><p>Review payouts and transfer {TOKEN} between your wallet and Buffer.</p></div>
      <div className="desk"><div className="stack">
      {!account.authenticated && (
        <Card>
          <p>Connect a wallet to see your positions.</p>
          <Needs />
          <p className="muted">Once a wallet is connected, this page offers 1,000 test USDC from the faucet. Test USDC has no value.</p>
        </Card>
      )}
      {account.authenticated && views.length === 0 && (
        <Card>
          <p>
            No open positions. <Link href="/">Buy one</Link>.
          </p>
        </Card>
      )}
      {views.map((view) => {
        const asset = BUFFER_CONFIG.assets.find((a) => a.index === view.asset);
        const floor = exitFloor(view, spread);
        return (
          <Card key={view.index}>
            <div className="row">
              <h2>
                {asset?.symbol ?? "Asset"} · {tokens(view.notional)}
              </h2>
              <span className="muted">
                {view.phase === "open" ? `${timeLeft(view.left)} left`
                  : view.phase === "fixing" ? `Sampling ${view.fixN} / ${CONSTANTS.MIN_SAMPLES} · ${timeLeft(view.left)} left`
                  : view.phase === "settled" ? "Settled" : "Expired"}
              </span>
            </div>
            {view.settled ? (
              <div className="row">
                <span className="muted">Fixing ${usd(view.settled.price)}</span>
                <strong className="num">pays {tokens(view.settled.payout)}</strong>
              </div>
            ) : (
              <div className="row">
                <span className="muted">Worth now, about</span>
                <strong className="num">{view.value === null ? "Unavailable" : tokens(BigInt(Math.round(view.value)))}</strong>
              </div>
            )}
            <div className="bar" role="img" aria-label="Value between the least and the most this position can pay">
              {view.bar !== null && !view.settled && <i style={{ left: `calc(${(view.bar * 100).toFixed(1)}% - 0.1rem)` }} />}
            </div>
            <div className="row muted num">
              <span>least {tokens(view.floor)}</span>
              <span>
                {pct(view.bufferBps)} buffer, +{pct(view.capBps)} cap{view.move !== null ? `, asset ${view.move >= 0 ? "+" : ""}${(view.move * 100).toFixed(1)}%` : ""}
              </span>
              <span>most {tokens(view.most)}</span>
            </div>
            {PHASE[view.phase] && <p className="muted">{PHASE[view.phase]}</p>}
            {view.phase === "open" && !view.exitRequested && (
              <button className="quiet" disabled={!current || floor === null || service.paused || actions.busy} onClick={() => floor !== null && void actions.requestExit(view.index, floor)}>
                {floor === null ? "Exit not available without a live price" : `Exit now for at least ${tokens(floor)}`}
              </button>
            )}
            {view.phase === "open" && !view.exitRequested && (
              <p className="muted">{exitNote(base?.config?.exitSpreadBps)}</p>
            )}
            {view.phase === "open" && view.exitRequested && (
              <div className="row">
                <span className="muted">Exit requested for at least {tokens(view.minOut)}. The request can fill until the fixing window starts.</span>
                <button className="quiet" disabled={!current || service.paused || actions.busy} onClick={() => void actions.cancelExit(view.index)}>
                  Cancel
                </button>
              </div>
            )}
            <Attribution />
          </Card>
        );
      })}
      {closed.length > 0 && (
        <Card title="Just closed">
          {closed.map((row) => (
            <div className="row entry" key={row.key}>
              <span>{row.title}</span>
              <strong className="num">{row.detail}</strong>
            </div>
          ))}
          <p className="muted">Positions that left your account while this page was open. The amounts are in your cash.</p>
        </Card>
      )}
      {account.authenticated && (
        <Card title="Activity">
          {activity.error ? (
            <p role="alert">The rollup’s history is unavailable right now.</p>
          ) : !activity.data ? (
            <p className="muted">Reading the rollup…</p>
          ) : activity.data.length === 0 ? (
            <p className="muted">You have sent no rollup transaction from this account yet.</p>
          ) : (
            <ul className="history">
              {activity.data.map((event) => (
                <li key={event.signature} data-status={event.failed ? "failed" : "ok"}>
                  <span>{event.label}{event.failed ? " failed" : ""}</span>
                  <span className="muted">{event.time === null ? "" : utcDay(event.time)}</span>
                  <a href={explorerTx(event.signature, true)} target="_blank" rel="noreferrer">
                    View
                  </a>
                </li>
              ))}
            </ul>
          )}
          <p className="muted">What you did with your account in the rollup, from the last 15 transactions the rollup lists for it. Deposits and payouts to your wallet happen on Solana and are not listed here.</p>
          <p className="muted">A View link opens Solana Explorer on the rollup. Explorer first asks whether to connect to devnet-as.magicblock.app, which is MagicBlock’s public devnet rollup endpoint. Press Connect to see the transaction.</p>
        </Card>
      )}
      </div>
      {account.authenticated && (
        <Card title="Cash">
          <div className="row">
            <span className="muted">Available</span>
            <strong className="num">{tokens(cash ?? 0n)}</strong>
          </div>
          <div className="row"><span className="muted">Wallet</span><strong>{base ? tokens(base.usdc) : "Checking…"}</strong></div>
          {BUFFER_CONFIG.faucet && !!account.address && !!base && !baseError && base.usdc < GRANT && (
            <>
              <button className="quiet" disabled={grant.pending || actions.busy || actions.syncingDeposit} onClick={faucet}>
                {grant.pending ? "Requesting…" : "Get 1,000 test USDC"}
              </button>
              {grant.error && <span role="alert">{grant.error}</span>}
            </>
          )}
          {grant.signature && <a href={explorerTx(grant.signature, false)} target="_blank" rel="noreferrer">View faucet transaction</a>}
          <Choice label="Transfer direction" value={direction} onChange={setDirection} options={[{value:"deposit",label:"Deposit"},{value:"withdraw",label:"Withdraw"}]} />
          {baseError || rollupError ? (
            <p role="alert">Waiting for a current account balance. Transfers are unavailable until the connection recovers.</p>
          ) : released ? (
            <p role="alert">This account has left the rollup and can only be closed. Finish closing it below. You can open a new one afterwards.</p>
          ) : missingDestination ? (
            <p role="alert">
              Your wallet’s {TOKEN} account is missing or unavailable. Restore it before withdrawing.
              {pending > 0n && ` ${tokens(pending)} is still pending. The keeper can retry payment once the account can receive ${TOKEN}.`}
            </p>
          ) : pending > 0n && <p className="muted">{tokens(pending)} is on its way to your wallet.</p>}
          {!deposit && !released && (
            <p className="muted">
              A first withdrawal can be paid as soon as Solana records the request. Gains and repeat withdrawals are paid after a checkpoint.
              {hint ? ` ${hint}` : " The service has not said when the next one may run."}
            </p>
          )}
          {actions.syncingDeposit && <p role="status">Deposit confirmed. Waiting for the updated balance.</p>}
          {paused && <p role="alert">{deposit ? "Deposits" : "Withdrawals"} are paused.</p>}
          <label>
            {deposit ? "Deposit from wallet" : "Withdraw to wallet"} in {TOKEN}{!deposit && fee > 0n ? ` (fee ${tokens(fee)})` : ""}
            <input inputMode="decimal" value={transfer} onChange={event => setTransfer(event.target.value)} placeholder="0.00" />
          </label>
          {firstTooSmall && <p role="alert">The first deposit opens your account and must be at least {tokens(CONSTANTS.MIN_NOTIONAL)}.</p>}
          {transfer && !valid && current && !paused && !released && !service.paused && !firstTooSmall && !noneLeft && <p role="alert">Enter a positive amount within your balance, including any fee.</p>}
          <button disabled={!valid || actions.busy || actions.syncingDeposit || grant.pending} onClick={async () => {
            if (amount && await (deposit ? actions.deposit(amount) : actions.withdraw(amount))) setTransfer("");
          }}>{deposit ? base?.receipt ? `Deposit ${TOKEN}` : "Open account and deposit" : `Withdraw ${TOKEN}`}</button>
          {deposit && !base?.receipt && <p className="muted">One signature. The sponsor pays the network fee and the rent of your account, so the wallet needs no SOL.</p>}
          {opening && sponsoredLine(opensLeft) && <p role={noneLeft ? "alert" : "status"} className={noneLeft ? undefined : "muted"}>{sponsoredLine(opensLeft)}</p>}
          {base?.receipt && (
            <>
              <button className="quiet" disabled={!current || closeReason !== null || service.paused || actions.busy || actions.syncingDeposit}
                onClick={() => void actions.closeAccount()}>
                {released ? "Finish closing account" : "Close account"}
              </button>
              <p className="muted">
                {closeReason ?? "Two signatures: the rollup hands the empty account back, then Solana closes it."}{" "}
                {closeReason?.includes("checkpoint") && hint ? `${hint} ` : ""}
                Closing returns the rent of the account to the sponsor that paid it.
              </p>
            </>
          )}
          <ActivityLog log={actions.log} />
        </Card>
      )}
      </div>
    </Shell>
  );
}
