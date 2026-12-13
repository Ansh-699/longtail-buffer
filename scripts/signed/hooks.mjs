// Test-only replacements for the Privy hooks. All signing happens on fresh
// wallet keys via Playwright, never in the app bundle.
import { useEffect, useState } from "react";
export function PrivyProvider({ children }) { return children; }
export function usePrivy() {
  const [ready, setReady] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  useEffect(() => {
    setReady(true);
    setAuthenticated(sessionStorage.getItem("testLogin") === "yes");
  }, []);
  return {
    ready, authenticated,
    login() { sessionStorage.setItem("testLogin","yes"); setAuthenticated(true); },
    logout() { sessionStorage.removeItem("testLogin"); setAuthenticated(false); },
    getAccessToken: () => window.bufferTestSession(),
    user: authenticated ? { linkedAccounts: [
      { type:"wallet", chainType:"solana", walletClientType:"privy", address:window.bufferTestOwner }
    ] } : null,
  };
}
export const useWallets = () => ({
  ready: typeof window !== "undefined",
  wallets: typeof window === "undefined" ? [] : [
    { address: window.bufferTestOwner, standardWallet: { isPrivyWallet: false } },
    { address: window.bufferTestOwner, standardWallet: { isPrivyWallet: true } },
  ],
});
export const useSignTransaction = () => ({
  async signTransaction({ transaction, wallet, chain }) {
    if (!wallet.standardWallet.isPrivyWallet) throw new Error("An external wallet was selected.");
    const wire = await window.bufferTestSign([...transaction], wallet.address, chain);
    return { signedTransaction: Uint8Array.from(wire) };
  },
});
