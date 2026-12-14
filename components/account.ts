"use client";

import { createContext, useContext } from "react";
import { noSigner, type SigningWallet } from "rollup-kit-web";

/** Who is using the app and how they sign. */
export interface Account {
  /** False until a remembered wallet has been tried (and Privy, if it is on, has loaded). */
  ready: boolean;
  authenticated: boolean;
  /** A browser wallet, an email login with Privy's embedded wallet, or nobody. */
  kind: "wallet" | "privy" | null;
  address: string | null;
  /** The wallet's name or the email signed in with, for display. */
  label: string | null;
  signer: SigningWallet;
  /** Opens the list of ways to connect. */
  login: () => void;
  logout: () => Promise<void>;
  /** The Privy access token the relayer checks; `null` for a browser wallet, whose signature is the proof. */
  getToken: () => Promise<string | null>;
}

export const signedOut: Account = {
  ready: true,
  authenticated: false,
  kind: null,
  address: null,
  label: null,
  signer: noSigner,
  login: () => undefined,
  logout: async () => undefined,
  getToken: async () => null,
};

export const AccountContext = createContext<Account>(signedOut);
export const useAccount = () => useContext(AccountContext);
