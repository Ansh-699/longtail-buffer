import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ID, rs, w, ws } from "rollup-kit-web";
import { beforeAll, describe, expect, it } from "vitest";

import { BufferProgram } from "../clients/buffer/src/index.ts";
import { embeddedSolanaWallet, verifyAccessToken, type Jwk } from "./privy.ts";
import { checkRelayTransaction } from "./relay.ts";

const PROGRAM = address("7dLnSpDarHNuit4jbi4SxXijMfKgZohXXa28C5sbyLXR");
const MINT = address("8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR");
const VALIDATOR = address("US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx");

let program: BufferProgram;
let relayer: KeyPairSigner;
let owner: KeyPairSigner;
let stranger: KeyPairSigner;

beforeAll(async () => {
  program = await BufferProgram.at(PROGRAM, MINT, VALIDATOR);
  // Any board will do: the relayer must refuse what touches it.
  await program.useBoard(new Uint8Array(8).fill(1));
  [relayer, owner, stranger] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
});

/** A transaction paid by `payer`, signed by `signers`, as the browser sends it to the relayer. */
async function wire(payer: Address, instructions: Instruction[], signers: KeyPairSigner[], version: 0 | 1 = 0): Promise<Uint8Array> {
  const message = pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await partiallySignTransaction(
    signers.map((signer) => signer.keyPair),
    compileTransaction(message),
  );
  return new Uint8Array(getTransactionEncoder().encode(signed));
}

const check = (bytes: Uint8Array) => checkRelayTransaction(bytes, program, relayer.address, owner.address);
const reason = async (bytes: Uint8Array) => {
  const result = await check(bytes);
  return result.ok ? "accepted" : result.reason;
};

describe("what the relayer pays for", () => {
  it("accepts opening the user's own account, depositing, both, or closing it", async () => {
    const open = await program.openAccount({ payer: relayer.address, owner: owner.address });
    const deposit = await program.deposit({ owner: owner.address, amount: 250_000_000n });
    const close = await program.closeAccount({ owner: owner.address, rentRecipient: relayer.address });
    expect(await check(await wire(relayer.address, [open, deposit], [owner]))).toEqual({ ok: true, kind: "open+deposit", owner: owner.address });
    expect(await check(await wire(relayer.address, [open], [owner]))).toEqual({ ok: true, kind: "open", owner: owner.address });
    expect(await check(await wire(relayer.address, [deposit], [owner]))).toEqual({ ok: true, kind: "deposit", owner: owner.address });
    expect(await check(await wire(relayer.address, [close], [owner]))).toEqual({ ok: true, kind: "close", owner: owner.address });
  });

  it("knows a wallet without a login by its signature, and asks it for a first deposit of 20 USDC", async () => {
    const rules = { bareOpen: false, minOpenDeposit: 20_000_000n };
    const asWallet = async (instructions: Instruction[], signers: KeyPairSigner[] = [stranger]) => {
      const result = await checkRelayTransaction(await wire(relayer.address, instructions, signers), program, relayer.address, null, rules);
      return result.ok ? result : result.reason;
    };
    const open = await program.openAccount({ payer: relayer.address, owner: stranger.address });
    const deposit = (amount: bigint) => program.deposit({ owner: stranger.address, amount });
    expect(await asWallet([open, await deposit(20_000_000n)])).toEqual({ ok: true, kind: "open+deposit", owner: stranger.address });
    expect(await asWallet([open])).toMatch(/together with a first deposit/);
    expect(await asWallet([open, await deposit(19_999_999n)])).toBe("The first deposit is at least 20 USDC.");
    // Later deposits may be of any size.
    expect(await asWallet([await deposit(1n)])).toEqual({ ok: true, kind: "deposit", owner: stranger.address });
    // Whoever signed is the owner, and only of their own account.
    const theirs = await program.openAccount({ payer: relayer.address, owner: owner.address });
    expect(await asWallet([{ ...theirs, accounts: (theirs.accounts ?? []).map((meta, i) => (i === 1 ? rs(stranger.address) : meta)) }, await deposit(20_000_000n)])).toMatch(/not the instruction/);
    expect(await asWallet([await deposit(5n)], [])).toMatch(/not signed/);
  });

  it("pays for a close only alone, for its owner, with the rent coming back", async () => {
    const close = await program.closeAccount({ owner: owner.address, rentRecipient: relayer.address });
    const open = await program.openAccount({ payer: relayer.address, owner: owner.address });
    const deposit = await program.deposit({ owner: owner.address, amount: 9n });
    for (const instructions of [[close, deposit], [deposit, close], [open, close], [close, close], [open, deposit, close]]) {
      expect(await reason(await wire(relayer.address, instructions, [owner]))).toMatch(/Only opening/);
    }
    // The rent to the owner, or to anyone else.
    for (const to of [owner.address, stranger.address]) {
      const elsewhere = await program.closeAccount({ owner: owner.address, rentRecipient: to });
      expect(await reason(await wire(relayer.address, [elsewhere], [owner]))).toMatch(/not the instruction/);
    }
    // Another wallet's account, signed by this one.
    const theirs = await program.closeAccount({ owner: stranger.address, rentRecipient: relayer.address });
    expect(await reason(await wire(relayer.address, [theirs], [stranger]))).toMatch(/your own wallet/);
    const forged = { ...theirs, accounts: [rs(owner.address), ...(theirs.accounts ?? []).slice(1)] };
    expect(await reason(await wire(relayer.address, [forged], [owner]))).toMatch(/not the instruction/);
    // Trailing data, a missing or an extra account, another program.
    const padded = { ...close, data: new Uint8Array([...(close.data ?? []), 1]) };
    expect(await reason(await wire(relayer.address, [padded], [owner]))).toMatch(/not the instruction/);
    const fewer = { ...close, accounts: (close.accounts ?? []).slice(0, 9) };
    expect(await reason(await wire(relayer.address, [fewer], [owner]))).toMatch(/not the instruction/);
    const extra = { ...close, accounts: [...(close.accounts ?? []), w(stranger.address)] };
    expect(await reason(await wire(relayer.address, [extra], [owner]))).toMatch(/not the instruction/);
    expect(await reason(await wire(relayer.address, [{ ...close, programAddress: MINT }], [owner]))).toMatch(/not the instruction/);
  });

  it("refuses a transaction it is not the fee payer of, or that the user did not sign", async () => {
    const deposit = await program.deposit({ owner: owner.address, amount: 1n });
    expect(await reason(await wire(owner.address, [deposit], [owner]))).toMatch(/fee payer/);
    expect(await reason(await wire(relayer.address, [deposit], []))).toMatch(/not signed/);
    expect(await reason(new Uint8Array([1, 2, 3]))).toMatch(/not a transaction/);
    // Bytes in the owner's signature slot that are not the owner's signature
    // of this message: the slot follows the count byte and the relayer's.
    const forged = await wire(relayer.address, [deposit], [owner]);
    forged.set(new Uint8Array(await crypto.subtle.sign("Ed25519", stranger.keyPair.privateKey, new Uint8Array(8))), 1 + 64);
    expect(await reason(forged)).toMatch(/not signed/);
  });

  it("refuses a version 1 transaction, whose message carries no instruction list to check", async () => {
    // @solana/kit 8 builds and decodes them; the kit's decodeRelayRequest refuses them.
    const open = await program.openAccount({ payer: relayer.address, owner: owner.address });
    expect(await check(await wire(relayer.address, [open], [owner], 0))).toEqual({ ok: true, kind: "open", owner: owner.address });
    expect(await reason(await wire(relayer.address, [open], [owner], 1))).toMatch(/not a transaction/);
  });

  it("refuses another wallet's account", async () => {
    // Signed in as `owner`, asking the relayer to open and fund a stranger's account.
    const open = await program.openAccount({ payer: relayer.address, owner: stranger.address });
    expect(await reason(await wire(relayer.address, [open], [stranger]))).toMatch(/your own wallet/);
    // The right signers, but the deposit is into someone else's receipt.
    const theirs = await program.deposit({ owner: stranger.address, amount: 5n });
    const forged = { ...theirs, accounts: [ws(owner.address), ...(theirs.accounts ?? []).slice(1)] };
    expect(await reason(await wire(relayer.address, [forged], [owner]))).toMatch(/not the instruction/);
  });

  it("refuses anything but the two instructions, exactly as the app builds them", async () => {
    const open = await program.openAccount({ payer: relayer.address, owner: owner.address });
    const deposit = await program.deposit({ owner: owner.address, amount: 9n });
    const buy = await program.buy({ owner: owner.address, slot: 0, tier: 1, notional: 20_000_000n, minCapBps: 0 });
    expect(await reason(await wire(relayer.address, [buy], [owner]))).toMatch(/Only opening/);
    expect(await reason(await wire(relayer.address, [deposit, open], [owner]))).toMatch(/Only opening/);
    expect(await reason(await wire(relayer.address, [open, deposit, deposit], [owner]))).toMatch(/Only opening/);
    // A system transfer out of the relayer, dressed up with a deposit's first byte.
    const drain: Instruction = { programAddress: SYSTEM_PROGRAM_ID, accounts: [ws(relayer.address), w(owner.address)], data: new Uint8Array([5, 0, 0, 0, 0, 0, 0, 0, 0]) };
    expect(await reason(await wire(relayer.address, [drain], []))).toMatch(/Only the relayer and your own wallet/);
    const drainSigned: Instruction = { ...drain, accounts: [ws(relayer.address), ws(owner.address)] };
    expect(await reason(await wire(relayer.address, [drainSigned], [owner]))).toMatch(/not the instruction/);
    // The same opcode sent to another program.
    const elsewhere = { ...deposit, programAddress: MINT };
    expect(await reason(await wire(relayer.address, [elsewhere], [owner]))).toMatch(/not the instruction/);
    // An extra account, a missing one, a zero amount, trailing data.
    const extra = { ...deposit, accounts: [...(deposit.accounts ?? []), w(stranger.address)] };
    expect(await reason(await wire(relayer.address, [extra], [owner]))).toMatch(/not the instruction/);
    const fewer = { ...open, accounts: (open.accounts ?? []).slice(0, 7) };
    expect(await reason(await wire(relayer.address, [fewer], [owner]))).toMatch(/not the instruction/);
    const zero = await program.deposit({ owner: owner.address, amount: 0n });
    expect(await reason(await wire(relayer.address, [zero], [owner]))).toMatch(/Nothing to deposit/);
    const longer = { ...deposit, data: new Uint8Array([...(deposit.data ?? []), 7]) };
    expect(await reason(await wire(relayer.address, [longer], [owner]))).toMatch(/Malformed/);
    const padded = { ...open, data: new Uint8Array([...(open.data ?? []), 9]) };
    expect(await reason(await wire(relayer.address, [padded], [owner]))).toMatch(/not the instruction/);
    // A third signer.
    const witnessed = { ...deposit, accounts: [...(deposit.accounts ?? []), ws(stranger.address)] };
    expect(await reason(await wire(relayer.address, [witnessed], [owner, stranger]))).toMatch(/Only the relayer and your own wallet/);
  });
});

describe("who is calling", () => {
  const b64url = (bytes: Uint8Array | string) =>
    Buffer.from(bytes as Uint8Array)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

  async function token(claims: Record<string, unknown>, key: CryptoKey, header: Record<string, unknown> = { alg: "ES256", typ: "JWT", kid: "k1" }) {
    const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(body));
    return `${body}.${b64url(new Uint8Array(signature))}`;
  }

  it("accepts only a live token of this app signed by one of its keys", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const keys: Jwk[] = [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" }];
    const claims = { iss: "privy.io", aud: "app-1", sub: "did:privy:abc", exp: 2_000 };
    const good = await token(claims, pair.privateKey);
    expect(await verifyAccessToken(good, keys, "app-1", 1_000)).toBe("did:privy:abc");
    // Expired, another app, another issuer, no subject.
    expect(await verifyAccessToken(good, keys, "app-1", 2_000)).toBeNull();
    expect(await verifyAccessToken(good, keys, "app-2", 1_000)).toBeNull();
    expect(await verifyAccessToken(await token({ ...claims, iss: "evil.io" }, pair.privateKey), keys, "app-1", 1_000)).toBeNull();
    expect(await verifyAccessToken(await token({ ...claims, sub: "" }, pair.privateKey), keys, "app-1", 1_000)).toBeNull();
    // Signed by someone else, or with the claims changed after signing.
    expect(await verifyAccessToken(await token(claims, other.privateKey), keys, "app-1", 1_000)).toBeNull();
    const [head, , signature] = good.split(".");
    const forged = `${head}.${b64url(JSON.stringify({ ...claims, sub: "did:privy:victim" }))}.${signature}`;
    expect(await verifyAccessToken(forged, keys, "app-1", 1_000)).toBeNull();
    // An unsigned token, or one claiming another algorithm.
    expect(await verifyAccessToken(await token(claims, pair.privateKey, { alg: "none" }), keys, "app-1", 1_000)).toBeNull();
    expect(await verifyAccessToken("a.b", keys, "app-1", 1_000)).toBeNull();
    expect(await verifyAccessToken("", [], "app-1", 1_000)).toBeNull();
  });

  it("finds the embedded Solana wallet among a user's linked accounts", () => {
    const user = {
      linked_accounts: [
        { type: "email", address: "a@example.com" },
        { type: "wallet", chain_type: "ethereum", wallet_client_type: "privy", address: "0xabc" },
        { type: "wallet", chain_type: "solana", wallet_client_type: "phantom", address: "External1111" },
        { type: "wallet", chain_type: "solana", wallet_client_type: "privy", address: "Embedded1111" },
      ],
    };
    expect(embeddedSolanaWallet(user)).toBe("Embedded1111");
    expect(embeddedSolanaWallet({ linked_accounts: user.linked_accounts.slice(0, 3) })).toBeNull();
    expect(embeddedSolanaWallet(null)).toBeNull();
    expect(embeddedSolanaWallet({})).toBeNull();
  });
});
