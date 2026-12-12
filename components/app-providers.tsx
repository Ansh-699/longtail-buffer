"use client";

import { createContext, useContext } from "react";
import dynamic from "next/dynamic";
import { noSigner, type SigningWallet } from "rollup-kit-web";

import { configured } from "@/features/buffer/config.ts";
import { PracticeProvider } from "./practice-provider.tsx";

// Keep wallet adapters out of the practice page’s startup path.
const LiveProvider = dynamic(() => import("./live-provider.tsx"));

/** Who is using the app and how they sign. */
export interface Account {
  /** False until Privy has loaded. */
  ready: boolean;
  authenticated: boolean;
  /** The embedded wallet's address, once it exists. */
  address: string | null;
  /** The email the user signed in with, for display. */
  label: string | null;
  signer: SigningWallet;
  login: () => void;
  logout: () => Promise<void>;
  /** The Privy access token the relayer checks. */
  getToken: () => Promise<string | null>;
}

const signedOut: Account = {
  ready: true,
  authenticated: false,
  address: null,
  label: null,
  signer: noSigner,
  login: () => undefined,
  logout: async () => undefined,
  getToken: async () => null,
};

export const AccountContext = createContext<Account>(signedOut);
export const useAccount = () => useContext(AccountContext);

export function AppProviders({ children }: { children: React.ReactNode }) {
  if (!configured()) return <PracticeProvider>{children}</PracticeProvider>;
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  // Without an app id no PrivyProvider is mounted, so nothing below may call
  // a Privy hook (they throw without one). The pages still render and read
  // the chain; signing in is simply not on offer.
  if (!appId) return <AccountContext.Provider value={signedOut}>{children}</AccountContext.Provider>;
  return <LiveProvider appId={appId}>{children}</LiveProvider>;
}
