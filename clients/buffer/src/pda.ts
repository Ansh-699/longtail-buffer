/** The program's addresses. */
import type { Address } from "@solana/kit";
import { addressBytes, pda, programDataPda } from "rollup-kit-web";

import { HYDRA_PROGRAM_ID } from "./constants.ts";

export interface Singletons {
  config: Address;
  vault: Address;
  vaultAuthority: Address;
  checkpoint: Address;
  pool: Address;
  series: Address;
  board: Address;
  /** The program's ProgramData account (upgradeable loader), which names the upgrade authority `InitConfig` requires. */
  programData: Address;
}

export async function singletons(program: Address): Promise<Singletons> {
  const [config, vault, vaultAuthority, checkpoint, pool, series, board] = await Promise.all(
    ["config", "vault", "vault-authority", "checkpoint", "pool", "series", "board"].map((seed) => pda(program, [seed])),
  );
  return { config, vault, vaultAuthority, checkpoint, pool, series, board, programData: await programDataPda(program) };
}

export interface UserPdas {
  receipt: Address;
  user: Address;
  ticket: Address;
}

/** The three accounts of one wallet: the receipt stays on mainnet, the other two are delegated. */
export async function userPdas(program: Address, owner: Address): Promise<UserPdas> {
  const key = addressBytes(owner);
  const [receipt, user, ticket] = await Promise.all(["receipt", "user", "ticket"].map((seed) => pda(program, [seed, key])));
  return { receipt, user, ticket };
}

/** The seed of the crank that samples listing `seriesId` in `slot`: `"buffer-sample", slot, id (LE)`, zero padded. */
export function crankSeed(slot: number, seriesId: number): Uint8Array {
  const seed = new Uint8Array(32);
  seed.set(new TextEncoder().encode("buffer-sample"));
  seed[13] = slot;
  new DataView(seed.buffer).setUint32(14, seriesId, true);
  return seed;
}

/** The Hydra crank `ScheduleSample` creates: `["crank", checkpoint, seed]` under Hydra. */
export const sampleCrank = (checkpoint: Address, slot: number, seriesId: number) =>
  pda(HYDRA_PROGRAM_ID, ["crank", addressBytes(checkpoint), crankSeed(slot, seriesId)]);
