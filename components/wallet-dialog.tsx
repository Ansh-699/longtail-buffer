"use client";

import { useEffect, useRef } from "react";

import { BUFFER_CONFIG } from "@/features/buffer/config.ts";

export interface WalletDialogProps {
  open: boolean;
  /** The names of the Solana wallets installed in this browser. */
  wallets: readonly string[];
  /** The wallet being asked to connect. */
  pending: string | null;
  error: string | null;
  connect: (name: string) => void;
  close: () => void;
  /** Present only when email login is configured. */
  email?: () => void;
}

/** Where each wallet keeps its network setting. Not checked against the wallets' current versions: the README lists a real wallet as not yet tried. */
const DEVNET_SWITCH = "Where the devnet switch is. Phantom: Settings, Developer Settings, Testnet Mode. Solflare: Settings, General, Network. Backpack: Settings, Solana, RPC Connection.";

const INSTALL = [
  ["Phantom", "https://phantom.com/download"],
  ["Solflare", "https://solflare.com/download"],
  ["Backpack", "https://backpack.app/download"],
] as const;

/** Lists the wallets found in the browser, or says which to install. */
export function WalletDialog({ open, wallets, pending, error, connect, close, email }: WalletDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  const network = `Solana ${BUFFER_CONFIG.cluster}`;
  const link = (index: number) => (
    <a href={INSTALL[index][1]} target="_blank" rel="noreferrer">
      {INSTALL[index][0]}
    </a>
  );

  return (
    <dialog ref={ref} className="walletDialog" aria-labelledby="wallet-dialog-title" onClose={close} onClick={(event) => event.target === ref.current && close()}>
      <div className="card">
        <h2 id="wallet-dialog-title">Connect wallet</h2>
        {wallets.length > 0 ? (
          <>
            {wallets.map((name) => (
              <button key={name} className="quiet" disabled={pending !== null} onClick={() => connect(name)}>
                {pending === name ? `Waiting for ${name}…` : name}
              </button>
            ))}
            <p className="muted">Set the wallet to {network} first. It needs no SOL, and test USDC comes from the faucet on the Positions page.</p>
            <p className="muted">{DEVNET_SWITCH}</p>
          </>
        ) : (
          <>
            <p>
              No Solana wallet extension was found in this browser. Install {link(0)}, {link(1)} or {link(2)}, set it to {network}, then reload this page.
            </p>
            <p className="muted">The wallet needs no SOL, and test USDC comes from the faucet on the Positions page.</p>
            <p className="muted">{DEVNET_SWITCH}</p>
            <p className="muted">On a phone, open this page in the browser inside the wallet’s app. That path has not been tried yet.</p>
          </>
        )}
        {email && (
          <button className="quiet" disabled={pending !== null} onClick={email}>
            Email
          </button>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="quiet" onClick={close}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
