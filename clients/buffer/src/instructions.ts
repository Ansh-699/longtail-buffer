/**
 * Instruction builders, one per opcode. `test/fixtures.test.ts` rebuilds an
 * instruction of every kind that succeeded in a LiteSVM run and compares
 * data and accounts byte for byte.
 *
 * "Mainnet" instructions go to Solana, "rollup" ones to the MagicBlock
 * rollup. With a validator set (rollup mode) the builders append the
 * delegation and commit accounts; without one (local mode) they do not.
 */
import type { AccountMeta, Address, Instruction, ReadonlyUint8Array } from "@solana/kit";
import {
  ataPda,
  commitTail,
  Data,
  delegationTail,
  HYDRA_EPHEMERAL_PROGRAM_ID,
  instruction,
  MAGIC_PROGRAM_ID,
  MAGIC_VAULT_ID,
  r,
  rs,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  w,
  ws,
  ZERO_ADDRESS,
  type Int,
} from "rollup-kit-web";

import { OPCODE } from "./constants.ts";
import { boardPda, sampleCrank, singletons, userPdas, type Singletons } from "./pda.ts";

/** The fee and delay settings of `InitConfig` and `SetRoles`. */
export interface Settings {
  /** Of a position's notional, paid by the pool when it opens. */
  protocolFeeBps: number;
  exitSpreadBps: number;
  /** Largest share of pool capital that may be locked. */
  utilMaxBps: number;
  /** USDC atoms per withdrawal request. */
  withdrawFee: Int;
  redeemDelayS: number;
}

export interface Roles {
  /** The zero address keeps the current admin. */
  newAdmin: Address;
  guardian: Address;
  reporters: readonly [Address, Address];
  keeper: Address;
  treasury: Address;
}

function settings(data: Data, s: Settings) {
  return data.u16(s.protocolFeeBps).u16(s.exitSpreadBps).u16(s.utilMaxBps).u64(s.withdrawFee).u32(s.redeemDelayS);
}

export class BufferProgram {
  readonly program: Address;
  readonly mint: Address;
  /** The MagicBlock validator the program was initialised with; the zero address in local mode. */
  readonly validator: Address;
  readonly pdas: Singletons;
  /**
   * The board the builders name: `["board", nonce]` at the nonce the
   * checkpoint account keeps. Set with `useBoard` once that is read; null
   * until then, and every builder that reads the board throws.
   */
  board: Address | null = null;

  // Plain fields, not parameter properties: Node runs this file as it is
  // (type stripping) for the scripts.
  private constructor(program: Address, mint: Address, validator: Address, pdas: Singletons) {
    this.program = program;
    this.mint = mint;
    this.validator = validator;
    this.pdas = pdas;
  }

  static async at(program: Address, mint: Address, validator: Address = ZERO_ADDRESS): Promise<BufferProgram> {
    return new BufferProgram(program, mint, validator, await singletons(program));
  }

  get rollup(): boolean {
    return this.validator !== ZERO_ADDRESS;
  }

  /** Names the board at `nonce` (`decodeCheckpoint(..).boardNonce`) in every builder from now on. */
  async useBoard(nonce: ReadonlyUint8Array): Promise<Address> {
    this.board = await boardPda(this.program, nonce);
    return this.board;
  }

  private boardAccount(): Address {
    if (!this.board) throw new Error("no board yet: read the checkpoint account's boardNonce and call useBoard");
    return this.board;
  }

  user = (owner: Address) => userPdas(this.program, owner);
  token = (owner: Address) => ataPda(owner, this.mint);

  private ix(data: Data, accounts: AccountMeta[]): Instruction {
    return instruction(this.program, data, accounts);
  }
  private delegation = async (account: Address) => (this.rollup ? delegationTail(account, this.program) : []);
  private commit = () => commitTail(this.validator);

  // ---- setup (mainnet)

  /** Only the program's upgrade authority may sign as `admin`. */
  initConfig(a: { admin: Address; settings: Settings }): Instruction {
    const p = this.pdas;
    return this.ix(settings(new Data(OPCODE.INIT_CONFIG).key(this.validator), a.settings), [
      ws(a.admin),
      w(p.config),
      r(p.vaultAuthority),
      w(p.vault),
      r(this.mint),
      r(TOKEN_PROGRAM_ID),
      r(SYSTEM_PROGRAM_ID),
      r(p.programData),
    ]);
  }

  setRoles(a: { admin: Address; settings: Settings } & Roles): Instruction {
    const data = new Data(OPCODE.SET_ROLES).key(a.newAdmin).key(a.guardian).key(a.reporters[0]).key(a.reporters[1]).key(a.keeper).key(a.treasury);
    return this.ix(settings(data, a.settings), [rs(a.admin), w(this.pdas.config)]);
  }

  /** The admin sets the flags; the guardian can only add pause bits. */
  setPause(a: { signer: Address; flags: number }): Instruction {
    return this.ix(new Data(OPCODE.SET_PAUSE).u8(a.flags), [rs(a.signer), w(this.pdas.config)]);
  }

  setAsset(a: { admin: Address; asset: number; enabled: number; settleSource: number; maxCapBps: number; maxSeriesNotional: Int }): Instruction {
    const data = new Data(OPCODE.SET_ASSET).u8(a.asset).u8(a.enabled).u8(a.settleSource).u16(a.maxCapBps).u64(a.maxSeriesNotional);
    return this.ix(data, [rs(a.admin), w(this.pdas.config)]);
  }

  /** Creates and delegates the checkpoint account, the pool and the series table. */
  async initSingletons(a: { admin: Address }): Promise<Instruction> {
    const p = this.pdas;
    const tails = await Promise.all([p.checkpoint, p.pool, p.series].map(this.delegation));
    return this.ix(new Data(OPCODE.INIT_SINGLETONS), [ws(a.admin), r(p.config), w(p.checkpoint), w(p.pool), w(p.series), r(SYSTEM_PROGRAM_ID), ...tails.flat()]);
  }

  // ---- custody

  /** Mainnet. The payer (a relayer, or the owner) pays the rent and gets it back at `closeAccount`. */
  async openAccount(a: { payer: Address; owner: Address }): Promise<Instruction> {
    const u = await this.user(a.owner);
    const tails = await Promise.all([u.user, u.ticket].map(this.delegation));
    return this.ix(new Data(OPCODE.OPEN_ACCOUNT), [
      ws(a.payer),
      rs(a.owner),
      r(this.pdas.config),
      w(u.receipt),
      w(u.user),
      w(u.ticket),
      r(SYSTEM_PROGRAM_ID),
      ...tails.flat(),
    ]);
  }

  /** Mainnet. From the owner's associated token account into the vault. */
  async deposit(a: { owner: Address; amount: Int }): Promise<Instruction> {
    const u = await this.user(a.owner);
    return this.ix(new Data(OPCODE.DEPOSIT).u64(a.amount), [
      rs(a.owner),
      r(this.pdas.config),
      w(u.receipt),
      w(await this.token(a.owner)),
      w(this.pdas.vault),
      r(TOKEN_PROGRAM_ID),
    ]);
  }

  /** Rollup. Commits the ticket with `payWithdrawal` as its post-commit action. */
  async requestWithdrawal(a: { owner: Address; amount: Int }): Promise<Instruction> {
    const u = await this.user(a.owner);
    const p = this.pdas;
    return this.ix(new Data(OPCODE.REQUEST_WITHDRAWAL).u64(a.amount), [
      rs(a.owner),
      r(p.config),
      w(u.user),
      r(u.receipt),
      w(u.ticket),
      w(p.pool),
      w(p.checkpoint),
      r(await this.token(a.owner)),
      ...(await this.commit()),
    ]);
  }

  /** Mainnet, by anyone: pays what the owner asked for and a checkpoint vouches for. Idempotent. */
  async payWithdrawal(a: { owner: Address }): Promise<Instruction> {
    const u = await this.user(a.owner);
    const p = this.pdas;
    return this.ix(new Data(OPCODE.PAY_WITHDRAWAL), [
      r(p.config),
      w(u.receipt),
      r(u.user),
      r(u.ticket),
      r(p.checkpoint),
      w(p.vault),
      r(p.vaultAuthority),
      w(await this.token(a.owner)),
      r(TOKEN_PROGRAM_ID),
    ]);
  }

  /** Rollup. Hands an empty, checkpointed account back to mainnet for `closeAccount`. */
  async releaseAccount(a: { owner: Address }): Promise<Instruction> {
    const u = await this.user(a.owner);
    const p = this.pdas;
    return this.ix(new Data(OPCODE.RELEASE_ACCOUNT), [rs(a.owner), r(p.config), w(u.user), r(u.receipt), w(u.ticket), w(p.checkpoint), ...(await this.commit())]);
  }

  /** Mainnet. `rentRecipient` is whoever paid at `openAccount` (`Receipt.payer`). */
  async closeAccount(a: { owner: Address; rentRecipient: Address }): Promise<Instruction> {
    const u = await this.user(a.owner);
    const p = this.pdas;
    return this.ix(new Data(OPCODE.CLOSE_ACCOUNT), [
      rs(a.owner),
      r(p.config),
      w(u.receipt),
      w(u.user),
      w(u.ticket),
      w(p.vault),
      r(p.vaultAuthority),
      w(await this.token(a.owner)),
      r(TOKEN_PROGRAM_ID),
      w(a.rentRecipient),
    ]);
  }

  // ---- the board (rollup; keeper and reporter)

  /**
   * Makes the board at `nonce` (a fresh `newNonce()` for every try: an
   * address someone funded is refused with `AddressTaken`, see
   * `withFreshNonce`) unless the board the checkpoint account names, at
   * `current`, still exists. Pass `current` whenever the checkpoint keeps a
   * nonce.
   */
  async initBoard(a: { keeper: Address; nonce: ReadonlyUint8Array; current?: ReadonlyUint8Array | null }): Promise<Instruction> {
    const p = this.pdas;
    const accounts = [ws(a.keeper), r(p.config), w(p.checkpoint), w(await boardPda(this.program, a.nonce)), r(SYSTEM_PROGRAM_ID), w(MAGIC_VAULT_ID), r(MAGIC_PROGRAM_ID)];
    if (a.current && a.current.some((byte) => byte !== 0)) accounts.push(r(await boardPda(this.program, a.current)));
    return this.ix(new Data(OPCODE.INIT_BOARD).raw(a.nonce), accounts);
  }

  /** `price` and `confidence` in micro-dollars, `volBps` and `fwdBps` annualised. */
  postPrice(a: { reporter: Address; asset: number; price: Int; confidence: Int; publishTime: Int; volBps: number; fwdBps: number }): Instruction {
    const data = new Data(OPCODE.POST_PRICE).u8(a.asset).i64(a.price).u64(a.confidence).i64(a.publishTime).u32(a.volBps).i32(a.fwdBps);
    return this.ix(data, [rs(a.reporter), r(this.pdas.config), r(this.pdas.checkpoint), w(this.boardAccount())]);
  }

  /** Up to 32 series; `caps` is one cap in bps per buffer tier, 0 = not on offer. */
  postQuotes(a: { reporter: Address; quotes: readonly { slot: number; caps: readonly number[] }[] }): Instruction {
    const data = new Data(OPCODE.POST_QUOTES).u8(a.quotes.length);
    for (const quote of a.quotes) {
      if (quote.caps.length !== 3) throw new RangeError("a quote carries one cap per buffer tier");
      data.u8(quote.slot);
      for (const cap of quote.caps) data.u16(cap);
    }
    const p = this.pdas;
    return this.ix(data, [rs(a.reporter), r(p.config), r(p.series), r(p.checkpoint), w(this.boardAccount())]);
  }

  postPoolMark(a: { reporter: Address; mark: Int }): Instruction {
    const p = this.pdas;
    return this.ix(new Data(OPCODE.POST_POOL_MARK).u64(a.mark), [rs(a.reporter), r(p.config), r(p.pool), r(p.checkpoint), w(this.boardAccount())]);
  }

  // ---- series (rollup)

  listSeries(a: { keeper: Address; slot: number; asset: number; expiry: Int; buyUntil: Int; maxCapBps: number; maxNotional: Int }): Instruction {
    const data = new Data(OPCODE.LIST_SERIES).u8(a.slot).u8(a.asset).i64(a.expiry).i64(a.buyUntil).u16(a.maxCapBps).u64(a.maxNotional);
    const p = this.pdas;
    return this.ix(data, [rs(a.keeper), r(p.config), w(p.series), r(p.checkpoint), w(this.boardAccount())]);
  }

  /** By anyone, and by the crank: adds the board price to the fixing. */
  sample(a: { slot: number }): Instruction {
    return this.ix(new Data(OPCODE.SAMPLE).u8(a.slot), [w(this.pdas.series), r(this.pdas.checkpoint), w(this.boardAccount())]);
  }

  finalize(a: { slot: number }): Instruction {
    return this.ix(new Data(OPCODE.FINALIZE).u8(a.slot), [w(this.pdas.series), r(this.pdas.checkpoint), w(this.boardAccount())]);
  }

  /**
   * Creates the Hydra crank that samples listing `seriesId` in `slot` every
   * 10 s, at `nonce` (fresh for every try, as for `initBoard`); the series
   * keeps it (`crankNonce`). One crank a listing.
   */
  async scheduleSample(a: { keeper: Address; slot: number; seriesId: number; nonce: ReadonlyUint8Array }): Promise<Instruction> {
    const p = this.pdas;
    return this.ix(new Data(OPCODE.SCHEDULE_SAMPLE).u8(a.slot).raw(a.nonce), [
      rs(a.keeper),
      r(p.config),
      w(p.checkpoint),
      w(p.series),
      r(this.boardAccount()),
      w(await sampleCrank(p.checkpoint, a.slot, a.seriesId, a.nonce)),
      w(MAGIC_VAULT_ID),
      r(MAGIC_PROGRAM_ID),
      r(HYDRA_EPHEMERAL_PROGRAM_ID),
    ]);
  }

  // ---- positions (rollup)

  /** The accounts every instruction that moves cash between a user and the pool takes after its signer. */
  private async trade(owner: Address): Promise<AccountMeta[]> {
    const u = await this.user(owner);
    const p = this.pdas;
    return [w(u.user), r(u.receipt), r(u.ticket), w(p.pool), w(p.series), r(this.boardAccount()), w(p.checkpoint)];
  }

  /** `tier` indexes `BUFFER_TIERS`; the buy is refused if the cap on the board is under `minCapBps`. */
  async buy(a: { owner: Address; slot: number; tier: number; notional: Int; minCapBps: number }): Promise<Instruction> {
    const data = new Data(OPCODE.BUY).u8(a.slot).u8(a.tier).u64(a.notional).u16(a.minCapBps);
    return this.ix(data, [rs(a.owner), r(this.pdas.config), ...(await this.trade(a.owner))]);
  }

  async requestExit(a: { owner: Address; index: number; minOut: Int }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.REQUEST_EXIT).u8(a.index).u64(a.minOut), [rs(a.owner), w((await this.user(a.owner)).user)]);
  }

  async cancelExit(a: { owner: Address; index: number }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.CANCEL_EXIT).u8(a.index), [rs(a.owner), w((await this.user(a.owner)).user)]);
  }

  async fillExit(a: { reporter: Address; owner: Address; index: number; value: Int }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.FILL_EXIT).u8(a.index).u64(a.value), [rs(a.reporter), r(this.pdas.config), ...(await this.trade(a.owner))]);
  }

  /** By anyone, once the series is settled or fell back. */
  async settlePosition(a: { owner: Address; index: number }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.SETTLE_POSITION).u8(a.index), await this.trade(a.owner));
  }

  // ---- the pool (rollup)

  private async poolAccounts(owner: Address): Promise<AccountMeta[]> {
    const u = await this.user(owner);
    const p = this.pdas;
    return [rs(owner), r(p.config), w(u.user), r(u.receipt), r(u.ticket), w(p.pool), r(this.boardAccount()), w(p.checkpoint)];
  }

  async lpDeposit(a: { owner: Address; amount: Int }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.LP_DEPOSIT).u64(a.amount), await this.poolAccounts(a.owner));
  }

  async lpRequestRedeem(a: { owner: Address; shares: Int }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.LP_REQUEST_REDEEM).u64(a.shares), [rs(a.owner), w((await this.user(a.owner)).user)]);
  }

  async lpRedeem(a: { owner: Address }): Promise<Instruction> {
    return this.ix(new Data(OPCODE.LP_REDEEM), await this.poolAccounts(a.owner));
  }

  async collectFees(a: { admin: Address; treasury: Address }): Promise<Instruction> {
    const u = await this.user(a.treasury);
    const p = this.pdas;
    return this.ix(new Data(OPCODE.COLLECT_FEES), [rs(a.admin), r(p.config), w(p.pool), w(u.user), r(u.receipt), r(u.ticket), w(p.checkpoint)]);
  }

  /** Cash to the pool for no shares: how the hedger's result reaches the providers. */
  async donate(a: { owner: Address; amount: Int }): Promise<Instruction> {
    const u = await this.user(a.owner);
    return this.ix(new Data(OPCODE.DONATE).u64(a.amount), [rs(a.owner), w(u.user), r(u.receipt), r(u.ticket), w(this.pdas.pool), w(this.pdas.checkpoint)]);
  }

  // ---- the checkpoint (rollup)

  beginCheckpoint(a: { keeper: Address }): Instruction {
    return this.ix(new Data(OPCODE.BEGIN_CHECKPOINT), [rs(a.keeper), r(this.pdas.config), w(this.pdas.checkpoint)]);
  }

  /** By anyone while a checkpoint is open, for an account flagged `USER_DIRTY`. */
  async checkpointUser(a: { owner: Address }): Promise<Instruction> {
    const u = await this.user(a.owner);
    return this.ix(new Data(OPCODE.CHECKPOINT_USER), [w(this.pdas.checkpoint), r(this.pdas.config), w(u.user), r(u.receipt), w(u.ticket), ...(await this.commit())]);
  }

  async finishCheckpoint(a: { keeper: Address }): Promise<Instruction> {
    const p = this.pdas;
    return this.ix(new Data(OPCODE.FINISH_CHECKPOINT), [rs(a.keeper), r(p.config), w(p.checkpoint), w(p.pool), w(p.series), ...(await this.commit())]);
  }
}
