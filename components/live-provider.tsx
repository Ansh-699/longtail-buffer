"use client";

import { useMemo } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { embeddedSolanaWallet } from "rollup-kit-web";
import { bufferSigner } from "@/features/buffer/signer.ts";
import { AccountContext, type Account } from "./app-providers.tsx";

export default function LiveProvider({ appId, children }: { appId: string; children: React.ReactNode }) {
  return (
    <PrivyProvider
      appId={appId}
      config={{
        // Must match the methods enabled in the Privy dashboard.
        loginMethods: ["email"],
        appearance: { walletChainType: "solana-only" },
        // Creation also requires Solana embedded wallets enabled in Privy.
        embeddedWallets: { solana: { createOnLogin: "all-users" }, showWalletUIs: false },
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
  const { wallets, ready: walletsReady } = useWallets();
  // Browser extensions can expose the same address before the embedded signer.
  const wallet = authenticated && walletsReady ? embeddedSolanaWallet(user?.linkedAccounts, wallets) ?? null : null;

  const account = useMemo<Account>(
    () => ({
      ready,
      authenticated,
      address: wallet?.address ?? null,
      label: user?.email?.address ?? null,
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
    [ready, authenticated, wallet, user?.email?.address, signTransaction, login, logout, getAccessToken],
  );
  return <AccountContext.Provider value={account}>{children}</AccountContext.Provider>;
}
