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
  /** bufferd's status endpoint, for the status page. */
  statusUrl: env(process.env.NEXT_PUBLIC_BUFFERD_STATUS_URL, ""),
  assets: ASSETS,
} as const;

export const configured = () => BUFFER_CONFIG.programId !== "" && BUFFER_CONFIG.mint !== "";

export const assetBySymbol = (symbol: string): AssetInfo | undefined => ASSETS.find((a) => a.symbol.toLowerCase() === symbol.toLowerCase());

export const chain = () => (BUFFER_CONFIG.cluster === "mainnet" ? "solana:mainnet" : "solana:devnet") as "solana:devnet" | "solana:mainnet";

export const explorerTx = (signature: string, rollup: boolean) =>
  rollup
    ? `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(BUFFER_CONFIG.erRpc)}`
    : `https://explorer.solana.com/tx/${signature}${BUFFER_CONFIG.cluster === "mainnet" ? "" : "?cluster=devnet"}`;
