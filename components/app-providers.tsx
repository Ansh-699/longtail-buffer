"use client";

import { createContext, useContext, useMemo } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { noSigner, type SigningWallet } from "rollup-kit-web";

import { configured } from "@/features/buffer/config.ts";
import { PracticeProvider } from "./practice-provider.tsx";
import { bufferSigner } from "@/features/buffer/signer.ts";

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

const AccountContext = createContext<Account>(signedOut);
export const useAccount = () => useContext(AccountContext);

export function AppProviders({ children }: { children: React.ReactNode }) {
  if (!configured()) return <PracticeProvider>{children}</PracticeProvider>;
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
  // Without an app id no PrivyProvider is mounted, so nothing below may call
  // a Privy hook (they throw without one). The pages still render and read
  // the chain; signing in is simply not on offer.
  if (!appId) return <AccountContext.Provider value={signedOut}>{children}</AccountContext.Provider>;
  return (
    <PrivyProvider
      appId={appId}
      config={{
        // Must match the methods enabled in the Privy dashboard.
        loginMethods: ["email", "google", "apple"],
        // Every user gets a Solana wallet they never see: it signs without
        // a prompt, which is what makes a buy one tap.
        embeddedWallets: { solana: { createOnLogin: "users-without-wallets" }, showWalletUIs: false },
      }}
    >
      <PrivyAccount>{children}</PrivyAccount>
    </PrivyProvider>
  );
}

/** Bridges Privy's hooks into `Account`. Only ever rendered under a PrivyProvider. */
function PrivyAccount({ children }: { children: React.ReactNode }) {
  const { ready, authenticated, user, login, logout, getAccessToken } = usePrivy();
  const { signTransaction } = useSignTransaction();
  const { wallets } = useWallets();
  // Match the same embedded account the relay selects. Browser extensions may appear first.
  const embedded = user?.linkedAccounts.find(a => a.type === "wallet" && a.chainType === "solana" && a.walletClientType === "privy");
  const wallet = authenticated && embedded?.type === "wallet" ? wallets.find(w => w.address === embedded.address) ?? null : null;

  const account = useMemo<Account>(
    () => ({
      ready,
      authenticated,
      address: wallet?.address ?? null,
      label: user?.email?.address ?? user?.google?.email ?? user?.apple?.email ?? null,
      signer: bufferSigner(authenticated, signTransaction, wallet),
      login,
      logout,
      getToken: async () => {
        try {
          return await getAccessToken();
        } catch {
          return null;
        }
      },
    }),
    [ready, authenticated, wallet, user?.email?.address, user?.google?.email, user?.apple?.email, signTransaction, login, logout, getAccessToken],
  );
  return <AccountContext.Provider value={account}>{children}</AccountContext.Provider>;
}
