/**
 * The relayer: pays the fee and the rent of a wallet's Solana
 * transactions, so a wallet holding no SOL can open an account, deposit
 * into it and later close it.
 *
 * `GET /api/relay` answers `{relayer, opensLeftToday, txLeftToday}`: the
 * fee payer the browser builds with, and what is left of the day.
 * `POST /api/relay`, body `{transaction}` (base64, signed by the wallet),
 * answers `{signature, kind}`, or 202 `{}` for a repeat of a transaction
 * that is still being sent.
 *
 * What stands between a request and the relayer's lamports, in order:
 *
 * 1. `checkRelayTransaction` (`relay.ts`): the transaction is exactly an
 *    `OpenAccount` with a first deposit, a `Deposit` or a `CloseAccount`
 *    of this program for the wallet that signed it, the relayer its fee
 *    payer. A wallet is known by its signature; there is no login. (A
 *    request with a Privy token is checked against that login's wallet
 *    instead.)
 * 2. The limits in D1, reserved in one statement before the relayer signs:
 *    one open account per wallet, a few new accounts a day, a few
 *    transactions per wallet a day and a ceiling on all of them. Wallets
 *    are free to make, so what bounds the spend is the daily numbers:
 *    each transaction costs the relayer the fee of two signatures, each
 *    open account its rent until it is closed (the figures, as the
 *    cluster gives them, are in `deploy/cloudflare/README.md`).
 * 3. Preflight: a transaction that would fail is refused by the node, its
 *    reservation is deleted and nothing is spent.
 *
 * The relayer's signature is what every limit protects, so it leaves the
 * Worker in two ways only: inside the transaction sent to the node, and in
 * the answer for a row marked `sent`. The relayer signs once, on the path
 * that has just reserved the row. A row is marked `sent` once the node did
 * not refuse the transaction, and such a row is never deleted. A row the
 * node refused is deleted without its signature having been in any answer:
 * whoever holds the wallet's half cannot complete and land the transaction
 * outside the limits.
 */
import { getSignatureFromTransaction, getTransactionDecoder, type Address, type KeyPairSigner } from "@solana/kit";
import { coSign } from "rollup-kit-web";

import { explain, type BufferProgram } from "../clients/buffer/src/index.ts";
import { call, dayOf, fail, fromBase64, json, nowS, posted, program, rpcUrl, send, setting, signer, type D1, type Env } from "./env.ts";
import { embeddedSolanaWallet, verifyAccessToken, type Jwk } from "./privy.ts";
import { checkRelayTransaction, type RelayKind, type RelayRules } from "./relay.ts";

/**
 * A reservation older than this whose transaction is not on Solana is
 * dead: a blockhash is accepted for about a minute, so it can no longer
 * land.
 */
export const STALE_AFTER_S = 150;

/** A wallet with no login: no account without a first deposit, and that deposit is a position's minimum. */
const WALLET_RULES: RelayRules = { bareOpen: false, minOpenDeposit: 20_000_000n };

const CLOSED = "The relayer is not open yet.";

/** How Privy is asked. The browser test replaces it; nothing else does. */
export type Ask = (url: string, init?: RequestInit) => Promise<Response>;

interface Relayer {
  db: D1;
  relayer: KeyPairSigner;
  program: BufferProgram;
  rpc: string;
  dailyOpens: number;
  perWallet: number;
  dailyTx: number;
  walletTx: number;
}

/** Everything the relayer needs, or null when this deployment has none: no database, no key or no program. */
async function relayerOf(env: Env): Promise<Relayer | null> {
  const rpc = rpcUrl(env);
  if (!env.DB || !rpc) return null;
  const [relayer, built] = await Promise.all([signer(env.RELAYER_KEYPAIR_JSON), program(env)]);
  if (!relayer || !built) return null;
  return {
    db: env.DB, relayer, rpc, program: built,
    dailyOpens: setting(env.RELAY_DAILY_OPENS, 5),
    perWallet: setting(env.RELAY_OPENS_PER_WALLET, 1),
    dailyTx: setting(env.RELAY_DAILY_TX, 200),
    walletTx: setting(env.RELAY_TX_PER_WALLET_DAY, 10),
  };
}

/** The embedded Solana wallet of the login `token` belongs to, or null when it is not a live login of this app. */
async function loginWallet(token: string, env: Env, ask: Ask): Promise<Address | null> {
  const appId = env.PRIVY_APP_ID;
  if (!appId || !env.PRIVY_APP_SECRET) return null;
  const keys = (await (await ask(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`)).json()) as { keys?: Jwk[] };
  const did = await verifyAccessToken(token, keys.keys ?? [], appId, nowS());
  if (!did) return null;
  const user = await ask(`https://auth.privy.io/api/v1/users/${encodeURIComponent(did)}`, {
    headers: { authorization: `Basic ${btoa(`${appId}:${env.PRIVY_APP_SECRET}`)}`, "privy-app-id": appId },
  });
  return user.ok ? (embeddedSolanaWallet(await user.json()) as Address | null) : null;
}

/**
 * The row a transaction asks for: the SHA-256 of its message, in hex. The
 * same message is the same row whatever signatures come with it, and two
 * messages never share one.
 */
export async function rowId(wire: Uint8Array): Promise<string> {
  const message = getTransactionDecoder().decode(wire).messageBytes;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(message)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface Used {
  /** Accounts this wallet holds through the relayer. */
  held: number;
  opens: number;
  mine: number;
  tx: number;
}

/** What is counted against each limit right now. Reservations count. */
async function used(db: D1, owner: string, day: string): Promise<Used> {
  const row = await db
    .prepare(
      "SELECT (SELECT COUNT(*) FROM relays WHERE owner = ? AND kind = 'open') AS held, (SELECT COUNT(*) FROM relays WHERE day = ? AND kind IN ('open', 'opened')) AS opens, (SELECT COUNT(*) FROM relays WHERE day = ? AND owner = ?) AS mine, (SELECT COUNT(*) FROM relays WHERE day = ?) AS tx",
    )
    .bind(owner, day, day, owner, day)
    .first<Used>();
  if (!row) throw new Error("The relayer's counts could not be read.");
  return row;
}

function overLimit({ perWallet, dailyOpens, walletTx, dailyTx }: Relayer, opening: boolean, { held, opens, mine, tx }: Used): Response | null {
  if (opening && held >= perWallet) return fail(429, "This wallet already has an account, or one is being opened. Close it before opening another.");
  if (opening && opens >= dailyOpens) return fail(429, `Today's ${dailyOpens} new accounts are taken. They reset at 00:00 UTC.`);
  if (mine >= walletTx) return fail(429, `This wallet has used today's ${walletTx} sponsored transactions. They reset at 00:00 UTC.`);
  if (tx >= dailyTx) return fail(429, "Today's sponsored transactions are used up. They reset at 00:00 UTC.");
  return null;
}

/**
 * Settles this wallet's stale `open` rows by reading Solana. An `open`
 * keeps the wallet's place while its account exists. Once the row is older
 * than `STALE_AFTER_S`, or a `CloseAccount` was relayed after it, and the
 * wallet's receipt is not on Solana, the account was closed or never
 * opened: the row becomes `opened`, which still counts in its day's
 * numbers and no longer holds the place. True when a place came free. If
 * the node does not answer, nothing is touched.
 */
async function settle({ db, rpc, program }: Relayer, owner: Address, now: number): Promise<boolean> {
  const stale = "owner = ? AND kind = 'open' AND (created_at < ? OR EXISTS (SELECT 1 FROM relays c WHERE c.owner = relays.owner AND c.kind = 'close' AND c.sent = 1 AND c.created_at > relays.created_at))";
  const waiting = await db.prepare(`SELECT COUNT(*) AS n FROM relays WHERE ${stale}`).bind(owner, now - STALE_AFTER_S).first<{ n: number }>();
  if (!waiting?.n) return false;
  const { receipt } = await program.user(owner);
  const account = await call<{ value: object | null }>(rpc, "getAccountInfo", [receipt, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
  if (!account || account.value !== null) return false;
  await db.prepare(`UPDATE relays SET kind = 'opened' WHERE ${stale}`).bind(owner, now - STALE_AFTER_S).run();
  return true;
}

/** `POST /api/relay`. `ask` is how Privy is reached, for a request that carries a login. */
export async function relayPost(request: Request, env: Env, ask: Ask = fetch): Promise<Response> {
  const body = await posted(request);
  if (body instanceof Response) return body;
  let open: Relayer | null;
  try {
    open = await relayerOf(env);
  } catch {
    open = null;
  }
  if (!open) return fail(503, CLOSED);
  const { db, relayer } = open;

  if (typeof body.transaction !== "string" || body.transaction.length > 1_644) return fail(400, "Send one transaction.");
  let wire: Uint8Array;
  try {
    wire = fromBase64(body.transaction);
  } catch {
    return fail(400, "Send one transaction.");
  }
  if (wire.length > 1_232) return fail(400, "Send one transaction.");

  // With a login, the wallet is the one Privy names. Without, it is whoever signed.
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  let known: Address | null = null;
  if (token) {
    known = await loginWallet(token, env, ask).catch(() => null);
    if (!known) return fail(401, "Sign in again to continue.");
  }
  const checked = await checkRelayTransaction(wire, open.program, relayer.address, known, token ? {} : WALLET_RULES);
  if (!checked.ok) return fail(403, checked.reason);
  const { owner } = checked;
  const kind: Exclude<RelayKind, "open+deposit"> = checked.kind === "open+deposit" ? "open" : checked.kind;
  const opening = kind === "open";

  const id = await rowId(wire);
  const now = nowS();
  const day = dayOf(now);
  try {
    // A reservation that was never signed was never sent.
    await db.prepare("DELETE FROM relays WHERE signature IS NULL AND sent = 0 AND created_at < ?").bind(now - STALE_AFTER_S).run();
    // Counting and inserting separately would let simultaneous requests
    // spend the same allowance. Reserve in one statement, before signing.
    const reserve = () =>
      db
        .prepare(
          "INSERT OR IGNORE INTO relays (id, owner, kind, day, created_at, signature, sent) SELECT ?, ?, ?, ?, ?, NULL, 0 WHERE (SELECT COUNT(*) FROM relays WHERE day = ?) < ? AND (SELECT COUNT(*) FROM relays WHERE day = ? AND owner = ?) < ? AND (? = 0 OR ((SELECT COUNT(*) FROM relays WHERE owner = ? AND kind = 'open') < ? AND (SELECT COUNT(*) FROM relays WHERE day = ? AND kind IN ('open', 'opened')) < ?)) RETURNING id",
        )
        .bind(id, owner, kind, day, now, day, open.dailyTx, day, owner, open.walletTx, opening ? 1 : 0, owner, open.perWallet, day, open.dailyOpens)
        .first<{ id: string }>();
    let reserved = await reserve();
    if (!reserved) {
      // The same transaction again reserves nothing and is not signed again.
      // Its signature is given only once the node did not refuse it: until
      // then the row may still be deleted, and a signature handed out for
      // it would be one the limits no longer count.
      const first = await db.prepare("SELECT signature, sent FROM relays WHERE id = ?").bind(id).first<{ signature: string | null; sent: number }>();
      if (first) return first.sent === 1 && first.signature ? json({ signature: first.signature, kind: checked.kind }) : json({}, 202);
      // Before saying this wallet already has an account: does Solana still show one?
      if (opening && (await used(db, owner, day)).held >= open.perWallet && (await settle(open, owner, now))) reserved = await reserve();
      if (!reserved) return overLimit(open, opening, await used(db, owner, day)) ?? fail(429, "The relayer is busy. Try again in a moment.");
    }
  } catch {
    return fail(503, "The relayer's limits could not be read. Try again shortly.");
  }

  // Only a row that was never marked sent: its signature has been in no answer.
  const release = () => db.prepare("DELETE FROM relays WHERE id = ? AND sent = 0").bind(id).run().catch(() => undefined);
  let signed: Uint8Array;
  let signature: string;
  try {
    // The one place the relayer signs: this request has just reserved the row.
    signed = await coSign(wire, relayer);
    signature = getSignatureFromTransaction(getTransactionDecoder().decode(signed));
    // Kept before sending, so a request that is cut off here stays counted.
    await db.prepare("UPDATE relays SET signature = ? WHERE id = ?").bind(signature, id).run();
  } catch {
    await release();
    return fail(502, "The relayer could not sign the transaction. Try again.");
  }

  const { accepted, refused } = await send(open.rpc, signed, signature);
  // A node that says the transaction was already processed has not refused it: it is on Solana.
  const said = refused as { message?: unknown; data?: { err?: unknown } } | undefined;
  const landed = said?.data?.err === "AlreadyProcessed" || (typeof said?.message === "string" && /already been processed/i.test(said.message));
  if (refused && !landed) {
    // Refused at preflight, so the node forwarded nothing, and the signed
    // bytes went nowhere else: the row was never marked sent, so no answer
    // carried its signature. The allowance is free again. The visitor is
    // told what the program said, never the node's own words or address.
    await release();
    return fail(502, explain(refused)?.message ?? "Solana refused the transaction before it was sent. Check your balance and try again.");
  }
  // Not refused: accepted, or no answer came, which may be after the node
  // forwarded it. From here the row is never deleted, and only now may its
  // signature be given out. The browser confirms it on Solana before it
  // calls anything done.
  try {
    await db.prepare("UPDATE relays SET sent = 1 WHERE id = ?").bind(id).run();
  } catch {
    return json({}, 202);
  }
  return json({ signature, kind: checked.kind }, accepted || landed ? 200 : 202);
}

/** `GET /api/relay`: who pays, and what is left of the day. */
export async function relayGet(env: Env): Promise<Response> {
  try {
    const open = await relayerOf(env);
    if (!open) return fail(503, CLOSED);
    const { opens, tx } = await used(open.db, "", dayOf(nowS()));
    const txLeftToday = Math.max(0, open.dailyTx - tx);
    return json({ relayer: open.relayer.address, opensLeftToday: Math.min(txLeftToday, Math.max(0, open.dailyOpens - opens)), txLeftToday });
  } catch {
    return fail(503, CLOSED);
  }
}
