import { noSigner, privySigner, type PrivySignTransaction, type SigningWallet } from "rollup-kit-web";

/**
 * The wallet that signs Buffer's transactions: the user's Privy embedded
 * Solana wallet, once Privy has signed them in. No session keys: the
 * embedded wallet signs without a prompt.
 */
export function bufferSigner<W extends { address: string }>(authenticated: boolean, sign: PrivySignTransaction<W>, wallet: W | null | undefined): SigningWallet {
  return authenticated ? privySigner(sign, wallet) : noSigner;
}
