/**
 * Devnet only: `POST /api/faucet`, body `{owner}`, sends 1,000 test USDC
 * to a wallet that holds less than that, so the flow can be tried without
 * funds. Answers `{signature, amount}`.
 *
 * The faucet key holds a reserve of test USDC and transfers from it. It is
 * not the mint's authority and never mints, and it transfers no SOL.
 *
 * A grant still costs it lamports: the fee and, when the wallet has no
 * token account, that account's rent. The wallet can take that rent for
 * itself by moving the tokens out and closing the account. What bounds it
 * is the number of grants a day, not the one-a-day rule for a wallet:
 * wallets are free to make. The figures, as the cluster gives them, are in
 * `deploy/cloudflare/README.md`.
 *
 * One grant per wallet per UTC day and a few grants a day, reserved in D1
 * in one statement before the faucet signs.
 */
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getSignatureFromTransaction,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";
import { ATA_PROGRAM_ID, Data, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, ataPda, instruction, r, rs, w, ws } from "rollup-kit-web";

import { call, dayOf, fail, fromBase64, json, nowS, posted, rpcUrl, send, setting, signer, type D1, type Env } from "./env.ts";
import { STALE_AFTER_S } from "./relayer.ts";

/** One grant: 1,000 test USDC, in atoms. */
export const GRANT = 1_000_000_000n;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

type Fetched = { value: ({ data: [string, string] } | null)[] };
/** The balance of an SPL token account, 0 when it does not exist. */
function balance(account: Fetched["value"][number]): bigint {
  const data = account ? fromBase64(account.data[0]) : new Uint8Array();
  return data.length >= 72 ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : 0n;
}

async function had(db: D1, owner: string, day: string, perDay: number): Promise<Response | null> {
  const row = await db.prepare("SELECT (SELECT COUNT(*) FROM grants WHERE owner = ? AND day = ?) AS mine, (SELECT COUNT(*) FROM grants WHERE day = ?) AS today").bind(owner, day, day).first<{ mine: number; today: number }>();
  if (!row) throw new Error("The faucet's counts could not be read.");
  if (row.mine > 0) return fail(429, "This wallet has had today's test USDC. Come back after 00:00 UTC.");
  if (row.today >= perDay) return fail(429, `Today's ${perDay} grants of test USDC are taken. The faucet opens again at 00:00 UTC.`);
  return null;
}

export async function faucetPost(request: Request, env: Env): Promise<Response> {
  if (env.NEXT_PUBLIC_CLUSTER !== "devnet" || env.NEXT_PUBLIC_ENABLE_FAUCET !== "1") return fail(404, "There is no faucet on this cluster.");
  const body = await posted(request);
  if (body instanceof Response) return body;
  const rpc = rpcUrl(env);
  const faucet = await signer(env.FAUCET_KEYPAIR_JSON);
  const db = env.DB;
  if (!db || !rpc || !faucet || !env.NEXT_PUBLIC_BUFFER_MINT) return fail(503, "The faucet is not open yet.");
  const mint = env.NEXT_PUBLIC_BUFFER_MINT as Address;
  let owner: Address;
  try {
    owner = address(body.owner as string);
  } catch {
    return fail(400, "Name a wallet.");
  }
  const perDay = setting(env.FAUCET_DAILY_GRANTS, 10);
  const now = nowS();
  const day = dayOf(now);

  let token: Address;
  let reserve: Address;
  try {
    // A reservation that was never signed was never sent.
    await db.prepare("DELETE FROM grants WHERE signature IS NULL AND created_at < ?").bind(now - STALE_AFTER_S).run();
    // Said here without asking Solana anything; enforced by the reservation below.
    const refused = await had(db, owner, day, perDay);
    if (refused) return refused;
    if ((await call<string>(rpc, "getGenesisHash", [])) !== DEVNET_GENESIS) return fail(403, "The faucet requires Solana devnet.");
    [token, reserve] = await Promise.all([ataPda(owner, mint), ataPda(faucet.address, mint)]);
    const { value } = await call<Fetched>(rpc, "getMultipleAccounts", [[token, reserve], { commitment: "confirmed", encoding: "base64" }]);
    if (balance(value[0]) >= GRANT) return fail(429, "This wallet already holds test USDC.");
    if (balance(value[1]) < GRANT) return fail(503, "The faucet is empty.");
    // One row per wallet per day, and no more rows than the day allows: one statement, before signing.
    const reserved = await db
      .prepare("INSERT OR IGNORE INTO grants (owner, day, created_at, signature) SELECT ?, ?, ?, NULL WHERE (SELECT COUNT(*) FROM grants WHERE day = ?) < ? RETURNING owner")
      .bind(owner, day, now, day, perDay)
      .first<{ owner: string }>();
    if (!reserved) return (await had(db, owner, day, perDay)) ?? fail(429, "The faucet is busy. Try again in a moment.");
  } catch {
    return fail(503, "The faucet could not read Solana or its limits. Try again shortly.");
  }

  const release = () => db.prepare("DELETE FROM grants WHERE owner = ? AND day = ?").bind(owner, day).run().catch(() => undefined);
  let wire: Uint8Array;
  let signature: string;
  try {
    const recent = await call<{ value: { blockhash: string; lastValidBlockHeight: number } }>(rpc, "getLatestBlockhash", [{ commitment: "confirmed" }]);
    const instructions = [
      // Associated token program, `CreateIdempotent`: nothing happens when the wallet has its token account.
      instruction(ATA_PROGRAM_ID, new Data(1), [ws(faucet.address), w(token), r(owner), r(mint), r(SYSTEM_PROGRAM_ID), r(TOKEN_PROGRAM_ID)]),
      // Token program, `Transfer`, out of the faucet's own token account.
      instruction(TOKEN_PROGRAM_ID, new Data(3).u64(GRANT), [w(reserve), w(token), rs(faucet.address)]),
    ];
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(faucet.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(recent.value.blockhash), lastValidBlockHeight: BigInt(recent.value.lastValidBlockHeight) }, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await partiallySignTransaction([faucet.keyPair], compileTransaction(message));
    wire = new Uint8Array(getTransactionEncoder().encode(signed));
    signature = getSignatureFromTransaction(signed);
    await db.prepare("UPDATE grants SET signature = ? WHERE owner = ? AND day = ?").bind(signature, owner, day).run();
  } catch {
    await release();
    return fail(502, "The faucet could not send. Try again.");
  }

  const { accepted, refused } = await send(rpc, wire, signature);
  if (refused) {
    // Refused before it was forwarded: the wallet's grant and the day's count are free again.
    await release();
    return fail(502, "The faucet could not send. Try again.");
  }
  // No answer may have come after the node forwarded it: the grant stays counted.
  return json({ signature, amount: GRANT.toString() }, accepted ? 200 : 202);
}
