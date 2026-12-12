"use client";

import { useMemo } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { bufferSigner } from "@/features/buffer/signer.ts";
import { AccountContext, type Account } from "./app-providers.tsx";

export default function LiveProvider({ appId, children }: { appId: string; children: React.ReactNode }) {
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
