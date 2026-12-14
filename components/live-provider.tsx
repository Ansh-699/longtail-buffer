"use client";

import { useMemo } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { embeddedSolanaWallet } from "rollup-kit-web";
import { bufferSigner } from "@/features/buffer/signer.ts";
import { AccountContext, type Account } from "./account.ts";
import { WalletDialog } from "./wallet-dialog.tsx";
import type { WalletSession } from "./wallet-provider.tsx";

/** Email login beside the browser wallet. Loaded only by a build that names a Privy app. */
export default function LiveProvider({ appId, session, children }: { appId: string; session: WalletSession; children: React.ReactNode }) {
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
      <PrivyAccount session={session}>{children}</PrivyAccount>
    </PrivyProvider>
  );
}

/**
 * Bridges Privy's hooks into `Account`. Only ever rendered under a
 * PrivyProvider. A connected browser wallet comes first; an email login is
 * the account only while no wallet is connected.
 */
function PrivyAccount({ session, children }: { session: WalletSession; children: React.ReactNode }) {
  const { ready, authenticated, user, login, logout, getAccessToken } = usePrivy();
  const { signTransaction } = useSignTransaction();
  const { wallets, ready: walletsReady } = useWallets();
  // Browser extensions can expose the same address before the embedded signer.
  const wallet = authenticated && walletsReady ? embeddedSolanaWallet(user?.linkedAccounts, wallets) ?? null : null;
  const { account: browser, dialog } = session;

  const account = useMemo<Account>(() => {
    if (browser.authenticated || !authenticated) return { ...browser, ready: browser.ready && ready };
    return {
      ready,
      authenticated,
      kind: "privy",
      address: wallet?.address ?? null,
      label: user?.email?.address ?? null,
      signer: bufferSigner(authenticated, signTransaction, wallet),
      login: browser.login,
      logout,
      getToken: async () => {
        try {
          return await getAccessToken();
        } catch {
          return null;
        }
      },
    };
  }, [browser, ready, authenticated, wallet, user?.email?.address, signTransaction, logout, getAccessToken]);

  const email = () => {
    dialog.close();
    login();
  };
  return (
    <AccountContext.Provider value={account}>
      {children}
      <WalletDialog {...dialog} email={email} />
    </AccountContext.Provider>
  );
}
