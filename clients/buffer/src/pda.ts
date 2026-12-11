/** The program's addresses. */
import type { Address, ReadonlyUint8Array } from "@solana/kit";
import { addressBytes, crankPda, crankSeed, pda, programDataPda } from "rollup-kit-web";

export interface Singletons {
  config: Address;
  vault: Address;
  vaultAuthority: Address;
  checkpoint: Address;
  pool: Address;
  series: Address;
  /** The program's ProgramData account (upgradeable loader), which names the upgrade authority `InitConfig` requires. */
  programData: Address;
}

export async function singletons(program: Address): Promise<Singletons> {
  const [config, vault, vaultAuthority, checkpoint, pool, series] = await Promise.all(
    ["config", "vault", "vault-authority", "checkpoint", "pool", "series"].map((seed) => pda(program, [seed])),
  );
  return { config, vault, vaultAuthority, checkpoint, pool, series, programData: await programDataPda(program) };
}

/**
 * The board: `["board", nonce]`, the nonce the checkpoint account keeps
 * (`decodeCheckpoint(..).boardNonce`). It is not at a fixed address because
 * anyone could block one for good by funding it on Solana first.
 */
export const boardPda = (program: Address, nonce: ReadonlyUint8Array) => pda(program, ["board", nonce]);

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

/** The seed of the crank that samples listing `seriesId` in `slot`: `"buffer-sample", slot, id (LE)`, zero padded; `ScheduleSample` puts its nonce in the last 8 bytes. */
export function sampleSeed(slot: number, seriesId: number): Uint8Array {
  const seed = new Uint8Array(32);
  seed.set(new TextEncoder().encode("buffer-sample"));
  seed[13] = slot;
  new DataView(seed.buffer).setUint32(14, seriesId, true);
  return seed;
}

/** The Hydra crank `ScheduleSample` creates at `nonce` (the series keeps it: `crankNonce`): `["crank", checkpoint, seed]` under Hydra. */
export const sampleCrank = (checkpoint: Address, slot: number, seriesId: number, nonce: ReadonlyUint8Array) =>
  crankPda(checkpoint, crankSeed(sampleSeed(slot, seriesId), nonce));
