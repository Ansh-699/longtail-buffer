"use client";

/**
 * Browser wallets found through the Wallet Standard (Phantom, Solflare,
 * Backpack). The only thing kept in the browser is the name of the wallet
 * last picked, so the next visit can reconnect without a prompt.
 */
import { getWallets } from "@wallet-standard/app";

/** The registry's own wallet and account types, so this file needs no second package. */
export type Wallet = ReturnType<ReturnType<typeof getWallets>["get"]>[number];
export type WalletAccount = Wallet["accounts"][number];

export interface SolanaWalletOption { name: string; wallet: Wallet }

interface ConnectFeature { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> }
interface DisconnectFeature { disconnect(): Promise<void> }
interface EventsFeature { on(event: "change", listener: (change: { accounts?: readonly WalletAccount[] }) => void): () => void }

const feature = <T>(wallet: Wallet, name: string) => (wallet.features as Record<string, unknown>)[name] as T | undefined;
const onSolana = (item: { chains: readonly string[] }) => item.chains.some((chain) => chain.startsWith("solana:"));
const isSolana = (wallet: Wallet) => onSolana(wallet) && !!feature(wallet, "standard:connect") && !!feature(wallet, "solana:signTransaction");

/** Installed Solana wallets that can sign a transaction, one per name. */
export function listSolanaWallets(): SolanaWalletOption[] {
  if (typeof window === "undefined") return [];
  const seen = new Set<string>();
  return getWallets().get().filter(isSolana).filter((wallet) => !seen.has(wallet.name) && seen.add(wallet.name)).map((wallet) => ({ name: wallet.name, wallet }));
}

/** The account of `accounts` to use: the first one on Solana. */
export const solanaAccount = (accounts: readonly WalletAccount[]): WalletAccount | null => accounts.find(onSolana) ?? accounts[0] ?? null;

/** `silent` reconnects only if the wallet already trusts this site (no prompt). */
export async function connectWallet(wallet: Wallet, silent = false): Promise<WalletAccount> {
  const { accounts } = await feature<ConnectFeature>(wallet, "standard:connect")!.connect(silent ? { silent: true } : undefined);
  const account = solanaAccount(accounts);
  if (!account) throw new Error(`${wallet.name} returned no account.`);
  return account;
}

export async function disconnectWallet(wallet: Wallet): Promise<void> {
  await feature<DisconnectFeature>(wallet, "standard:disconnect")?.disconnect().catch(() => undefined);
}

/** Calls `listener` with the wallet's accounts when the user switches account or disconnects inside the wallet. */
export function onAccountsChanged(wallet: Wallet, listener: (accounts: readonly WalletAccount[]) => void): () => void {
  return feature<EventsFeature>(wallet, "standard:events")?.on("change", ({ accounts }) => accounts && listener(accounts)) ?? (() => undefined);
}

// A cached snapshot for useSyncExternalStore, recomputed when a wallet registers.
const NO_WALLETS: SolanaWalletOption[] = [];
let snapshot: SolanaWalletOption[] | null = null;
const sameWallets = (a: readonly SolanaWalletOption[], b: readonly SolanaWalletOption[]) => a.length === b.length && a.every((option, index) => option.wallet === b[index].wallet);

export function subscribeSolanaWallets(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const refresh = () => {
    const next = listSolanaWallets();
    if (snapshot && sameWallets(snapshot, next)) return;
    snapshot = next;
    listener();
  };
  const api = getWallets();
  const off = [api.on("register", refresh), api.on("unregister", refresh)];
  // Extensions register asynchronously at page load. One that registered
  // between the first snapshot and this subscription fired no event we
  // could hear, so read once more now.
  refresh();
  return () => off.forEach((dispose) => dispose());
}
export function getSolanaWalletsSnapshot(): SolanaWalletOption[] {
  snapshot ??= listSolanaWallets();
  return snapshot;
}
export const getServerSolanaWalletsSnapshot = () => NO_WALLETS;

const REMEMBERED = "buffer:wallet";
/** The name of the wallet last picked, for a silent reconnect on the next visit. */
export function rememberedWallet(): string | null {
  try { return localStorage.getItem(REMEMBERED); } catch { return null; }
}
export function rememberWallet(name: string | null) {
  try { if (name) localStorage.setItem(REMEMBERED, name); else localStorage.removeItem(REMEMBERED); } catch { /* Storage is blocked: no reconnect next time. */ }
}
