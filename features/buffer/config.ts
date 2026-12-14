/** Where Buffer lives. Everything here is public and set at build time. */
import { ASSETS, type AssetInfo } from "@/clients/buffer/src/index.ts";

const env = (value: string | undefined, fallback: string) => (value && value.length > 0 ? value : fallback);

export const BUFFER_CONFIG = {
  cluster: env(process.env.NEXT_PUBLIC_CLUSTER, "devnet") as "devnet" | "mainnet",
  /** Empty until the program is deployed: the pages then say so instead of failing. */
  programId: env(process.env.NEXT_PUBLIC_BUFFER_PROGRAM_ID, ""),
  mint: env(process.env.NEXT_PUBLIC_BUFFER_MINT, ""),
  validator: env(process.env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR, "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57"),
  l1Rpc: env(process.env.NEXT_PUBLIC_L1_RPC_URL, "https://rpc.magicblock.app/devnet"),
  erRpc: env(process.env.NEXT_PUBLIC_ER_RPC_URL, "https://devnet-as.magicblock.app"),
  /** What the price service says of itself: this site's own proxy of bufferd's status. */
  statusUrl: env(process.env.NEXT_PUBLIC_BUFFERD_STATUS_URL, "/api/service"),
  /** The devnet faucet is offered only by a build that asks for it. */
  faucet: process.env.NEXT_PUBLIC_CLUSTER === "devnet" && process.env.NEXT_PUBLIC_ENABLE_FAUCET === "1",
  assets: ASSETS,
} as const;

export const configured = () => BUFFER_CONFIG.programId !== "" && BUFFER_CONFIG.mint !== "";

export const assetBySymbol = (symbol: string): AssetInfo | undefined => ASSETS.find((a) => a.symbol.toLowerCase() === symbol.toLowerCase());

export const chain = () => (BUFFER_CONFIG.cluster === "mainnet" ? "solana:mainnet" : "solana:devnet") as "solana:devnet" | "solana:mainnet";

/** Shown on every page, in the notice and in the footer. */
export const NETWORK_NOTICE = BUFFER_CONFIG.cluster === "mainnet" ? "Solana mainnet · Capital is at risk" : "Solana devnet · test tokens with no value";

/** What the token is called on the pages. Devnet tokens are test tokens and are never written with a dollar sign. */
export const TOKEN = BUFFER_CONFIG.cluster === "mainnet" ? "USDC" : "test USDC";

/** What a visitor needs, said on the page before "Connect wallet" is pressed. */
export const WALLET_NEEDS =
  "To try it you need a Solana wallet set to devnet: the Phantom, Solflare or Backpack extension on a computer. On a phone, open this page inside the wallet app’s browser (not yet tried). The wallet needs no SOL. Test USDC comes from the faucet on the Positions page.";

export const explorerTx = (signature: string, rollup: boolean) =>
  rollup
    ? `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(BUFFER_CONFIG.erRpc)}`
    : `https://explorer.solana.com/tx/${signature}${BUFFER_CONFIG.cluster === "mainnet" ? "" : "?cluster=devnet"}`;
