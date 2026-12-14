"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { noSigner, walletStandardSigner } from "rollup-kit-web";

import {
  connectWallet,
  disconnectWallet,
  getServerSolanaWalletsSnapshot,
  getSolanaWalletsSnapshot,
  onAccountsChanged,
  rememberWallet,
  rememberedWallet,
  solanaAccount,
  subscribeSolanaWallets,
  type Wallet,
  type WalletAccount,
} from "@/lib/standard-wallets.ts";
import { AccountContext, type Account } from "./account.ts";
import { WalletDialog, type WalletDialogProps } from "./wallet-dialog.tsx";

// Email login is Privy's. Only a build that names a Privy app asks for its
// code: without one this is `null` and no page requests that chunk.
const LiveProvider = process.env.NEXT_PUBLIC_PRIVY_APP_ID ? dynamic(() => import("./live-provider.tsx")) : null;

/** The browser wallet's side of `Account`, and the dialog that connects one. */
export interface WalletSession {
  account: Account;
  dialog: WalletDialogProps;
}

const noToken = async () => null;

function useWalletSession(): WalletSession {
  const wallets = useSyncExternalStore(subscribeSolanaWallets, getSolanaWalletsSnapshot, getServerSolanaWalletsSnapshot);
  const [connected, setConnected] = useState<{ wallet: Wallet; account: WalletAccount } | null>(null);
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tried = useRef(false);

  // A returning visitor reconnects to the wallet they last chose, without a
  // prompt. Extensions register a moment after the page loads, so this runs
  // again when the list changes, until the remembered one has been tried.
  useEffect(() => {
    if (tried.current) return;
    const name = rememberedWallet();
    const option = name ? wallets.find((candidate) => candidate.name === name) : undefined;
    if (name && !option) return;
    tried.current = true;
    if (!option) {
      setReady(true);
      return;
    }
    connectWallet(option.wallet, true)
      .then((account) => setConnected((current) => current ?? { wallet: option.wallet, account }))
      .catch(() => rememberWallet(null))
      .finally(() => setReady(true));
  }, [wallets]);

  // A remembered wallet that never registers (uninstalled, disabled) must not hold the page.
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 1_500);
    return () => clearTimeout(timer);
  }, []);

  // Follow the wallet when the user switches account or disconnects inside it.
  const wallet = connected?.wallet;
  useEffect(() => {
    if (!wallet) return;
    return onAccountsChanged(wallet, (accounts) => {
      const account = solanaAccount(accounts);
      if (!account) rememberWallet(null);
      setConnected((current) => (current?.wallet !== wallet ? current : account ? { wallet, account } : null));
    });
  }, [wallet]);

  const connect = useCallback(
    async (name: string) => {
      const option = wallets.find((candidate) => candidate.name === name);
      if (!option) return;
      tried.current = true;
      setPending(name);
      setError(null);
      try {
        const account = await connectWallet(option.wallet);
        setConnected({ wallet: option.wallet, account });
        rememberWallet(name);
        setReady(true);
        setOpen(false);
      } catch {
        setError(`${name} did not connect. Approve the request in the wallet, then try again.`);
      } finally {
        setPending(null);
      }
    },
    [wallets],
  );

  const login = useCallback(() => {
    setError(null);
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const logout = useCallback(async () => {
    rememberWallet(null);
    setConnected(null);
    if (wallet) await disconnectWallet(wallet);
  }, [wallet]);

  const account = useMemo<Account>(
    () => ({
      ready,
      authenticated: connected !== null,
      kind: connected ? "wallet" : null,
      address: connected?.account.address ?? null,
      label: connected?.wallet.name ?? null,
      signer: connected ? walletStandardSigner(connected.wallet, connected.account) : noSigner,
      login,
      logout,
      getToken: noToken,
    }),
    [ready, connected, login, logout],
  );
  const names = useMemo(() => wallets.map(({ name }) => name), [wallets]);
  return { account, dialog: { open, wallets: names, pending, error, connect, close } };
}

/**
 * Supplies `AccountContext` from a Wallet Standard wallet. With a Privy app
 * configured, Privy is nested inside and the dialog also offers "Email".
 */
export function WalletProvider({ children }: { children: React.ReactNode }) {
  const session = useWalletSession();
  if (LiveProvider) {
    return (
      <LiveProvider appId={process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ""} session={session}>
        {children}
      </LiveProvider>
    );
  }
  return (
    <AccountContext.Provider value={session.account}>
      {children}
      <WalletDialog {...session.dialog} />
    </AccountContext.Provider>
  );
}
