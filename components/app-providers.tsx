"use client";

import { configured } from "@/features/buffer/config.ts";
import { ServiceProvider } from "./service-provider.tsx";
import { WalletProvider } from "./wallet-provider.tsx";

export { AccountContext, useAccount, type Account } from "./account.ts";

/**
 * Everything the pages read is on Solana or in the rollup, so a build that
 * names no program and no mint has nothing to show: it says so and renders
 * nothing else.
 */
export function AppProviders({ children }: { children: React.ReactNode }) {
  if (!configured()) {
    return (
      <main>
        <p role="alert">No network is configured for this build</p>
      </main>
    );
  }
  return (
    <ServiceProvider>
      <WalletProvider>{children}</WalletProvider>
    </ServiceProvider>
  );
}
