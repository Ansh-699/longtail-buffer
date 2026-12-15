import { createKeyPairSignerFromBytes, generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { coSign } from "rollup-kit-web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OPCODE } from "../clients/buffer/src/index.ts";
import worker, { NOT_FOUND_PAGE, type WorkerEnv } from "./index.ts";
import { NOON, USDC, error, harness, type Harness } from "./harness.ts";
import { STALE_AFTER_S, relayPost, rowId } from "./relayer.ts";

let h: Harness;
afterEach(() => h?.done());

const DAY = "2026-12-14";
const left = async (h: Harness) => (await h.fetch("/api/relay")).json() as Promise<{ relayer: string; opensLeftToday: number; txLeftToday: number }>;
const wireOf = (body: string) => new Uint8Array(Buffer.from((JSON.parse(body) as { transaction: string }).transaction, "base64"));
/** The signature the relayer would put on `body`'s transaction, worked out by the test with the relayer's key. */
const relayerSignature = async (h: Harness, body: string) =>
  getSignatureFromTransaction(getTransactionDecoder().decode(await coSign(wireOf(body), await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(h.env.RELAYER_KEYPAIR_JSON!) as number[])))));
const without = (h: Harness, ...names: (keyof WorkerEnv)[]) => Object.fromEntries(Object.entries(h.env).filter(([name]) => !names.includes(name as keyof WorkerEnv))) as unknown as WorkerEnv;

describe("the relayer", () => {
  it("opens an account with its first deposit for a wallet it knows only by its signature", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    // No login, no token: the wallet holds no SOL and pays nothing.
    const response = await h.relay(await h.open(alice, 20n * USDC));
    expect(response.status).toBe(200);
    const { signature, kind } = (await response.json()) as { signature: string; kind: string };
    expect(kind).toBe("open+deposit");
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.sent[0]).toMatchObject({ signature, feePayer: h.relayer, signers: [h.relayer, alice.address] });
    expect(h.chain.sent[0].instructions.map((ix) => ix.data?.[0])).toEqual([OPCODE.OPEN_ACCOUNT, OPCODE.DEPOSIT]);
    expect(h.rows()).toEqual([{ owner: alice.address, kind: "open", day: DAY, signature, sent: 1 }]);
    expect(await left(h)).toEqual({ relayer: h.relayer, opensLeftToday: 4, txLeftToday: 199 });
    // Later deposits are relayed too.
    const more = await h.relay(await h.deposit(alice));
    expect(more.status).toBe(200);
    expect(((await more.json()) as { kind: string }).kind).toBe("deposit");
    expect(h.rows().map((row) => row.kind).sort()).toEqual(["deposit", "open"]);
  });

  it("refuses an account without a first deposit, or with one under 20 USDC", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    const bare = await h.relay(await h.body(alice, [await h.program.openAccount({ payer: h.relayer, owner: alice.address })]));
    expect(bare.status).toBe(403);
    expect(await error(bare)).toBe("Open your account together with a first deposit.");
    const small = await h.relay(await h.open(alice, 20n * USDC - 1n));
    expect(small.status).toBe(403);
    expect(await error(small)).toBe("The first deposit is at least 20 USDC.");
    // Refused before anything is reserved, signed or sent.
    expect(h.rows()).toEqual([]);
    expect(h.chain.asked).toEqual([]);
    // A login the Worker cannot check is no login: it does not fall back to the signature.
    const token = await h.relay(await h.open(alice), { authorization: "Bearer anything" });
    expect(token.status).toBe(401);
    expect(h.rows()).toEqual([]);
  });

  it("closes an account, alone in its transaction and for the wallet that signed", async () => {
    h = await harness();
    const [alice, bob] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    const close = await h.program.closeAccount({ owner: alice.address, rentRecipient: h.relayer });
    // With anything else beside it, or for an account that is not the signer's.
    const deposit = await h.program.deposit({ owner: alice.address, amount: USDC });
    for (const instructions of [[close, deposit], [deposit, close], [close, close]]) expect((await h.relay(await h.body(alice, instructions))).status).toBe(403);
    expect((await h.relay(await h.body(bob, [{ ...close, accounts: (close.accounts ?? []).map((meta, i) => (i === 0 ? { ...meta, address: bob.address } : meta)) }]))).status).toBe(403);
    // The rent to anyone but the relayer.
    expect((await h.relay(await h.body(alice, [await h.program.closeAccount({ owner: alice.address, rentRecipient: alice.address })]))).status).toBe(403);
    expect(h.chain.sent).toHaveLength(1);

    const closed = await h.relay(await h.body(alice, [close]));
    expect(closed.status).toBe(200);
    expect(((await closed.json()) as { kind: string }).kind).toBe("close");
    expect(h.chain.sent[1].instructions.map((ix) => ix.data?.[0])).toEqual([OPCODE.CLOSE_ACCOUNT]);
    // The tenth account of CloseAccount is who gets the rent.
    expect(h.chain.sent[1].instructions[0].accounts?.[9].address).toBe(h.relayer);
    expect(h.chain.receipts.size).toBe(0);
  });

  it("holds a wallet to one open account until Solana shows it closed", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    const second = await h.relay(await h.open(alice));
    expect(second.status).toBe(429);
    expect(await error(second)).toBe("This wallet already has an account, or one is being opened. Close it before opening another.");
    expect(h.chain.sent).toHaveLength(1);
    // Closed through the relayer: the next open is paid for at once.
    vi.setSystemTime(NOON + 60_000);
    expect((await h.relay(await h.close(alice))).status).toBe(200);
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    expect(h.rows().map((row) => row.kind).sort()).toEqual(["close", "open", "opened"]);
    // Days later the wallet still has that account.
    vi.setSystemTime(NOON + 3 * 86_400_000);
    expect((await h.relay(await h.open(alice))).status).toBe(429);
    // Closed without the relayer: found out from Solana.
    h.chain.receipts.clear();
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    // An open too young to judge keeps the place even while Solana does not show its account yet.
    h.chain.receipts.clear();
    expect((await h.relay(await h.open(alice))).status).toBe(429);
    vi.setSystemTime(NOON + 3 * 86_400_000 + (STALE_AFTER_S + 1) * 1_000);
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    // A node that does not say is not an account that is gone.
    h.chain.receipts.clear();
    vi.setSystemTime(NOON + 3 * 86_400_000 + 2 * (STALE_AFTER_S + 1) * 1_000);
    h.chain.down = true;
    expect((await h.relay(await h.open(alice))).status).toBe(429);
    expect(h.rows().filter((row) => row.kind === "open")).toHaveLength(1);
    expect(h.chain.sent).toHaveLength(5);
  });

  it("stops at the day's new accounts and starts again at 00:00 UTC", async () => {
    h = await harness({ RELAY_DAILY_OPENS: "2" });
    const wallets = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
    expect((await h.relay(await h.open(wallets[0]))).status).toBe(200);
    expect((await h.relay(await h.open(wallets[1]))).status).toBe(200);
    expect(await left(h)).toMatchObject({ opensLeftToday: 0, txLeftToday: 198 });
    const third = await h.relay(await h.open(wallets[2]));
    expect(third.status).toBe(429);
    expect(await error(third)).toBe("Today's 2 new accounts are taken. They reset at 00:00 UTC.");
    // Closing one does not give the day's place back: the fee was spent.
    expect((await h.relay(await h.close(wallets[0]))).status).toBe(200);
    expect((await h.relay(await h.open(wallets[2]))).status).toBe(429);
    // Deposits are not new accounts.
    expect((await h.relay(await h.deposit(wallets[1]))).status).toBe(200);
    // One second before midnight it still holds; at midnight it does not.
    vi.setSystemTime(NOON + 12 * 3_600_000 - 1_000);
    expect((await h.relay(await h.open(wallets[2]))).status).toBe(429);
    vi.setSystemTime(NOON + 12 * 3_600_000);
    expect(await left(h)).toMatchObject({ opensLeftToday: 2, txLeftToday: 200 });
    expect((await h.relay(await h.open(wallets[2]))).status).toBe(200);
  });

  it("caps every relayed transaction, per wallet and per day", async () => {
    h = await harness({ RELAY_TX_PER_WALLET_DAY: "3", RELAY_DAILY_TX: "5" });
    const [alice, bob, carol] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    expect((await h.relay(await h.deposit(alice))).status).toBe(200);
    expect((await h.relay(await h.deposit(alice))).status).toBe(200);
    const fourth = await h.relay(await h.deposit(alice));
    expect(fourth.status).toBe(429);
    expect(await error(fourth)).toBe("This wallet has used today's 3 sponsored transactions. They reset at 00:00 UTC.");
    // A close counts like any other.
    expect((await h.relay(await h.close(alice))).status).toBe(429);
    expect((await h.relay(await h.open(bob))).status).toBe(200);
    expect((await h.relay(await h.deposit(bob))).status).toBe(200);
    expect(await left(h)).toMatchObject({ opensLeftToday: 0, txLeftToday: 0 });
    const sixth = await h.relay(await h.open(carol));
    expect(sixth.status).toBe(429);
    expect(await error(sixth)).toBe("Today's sponsored transactions are used up. They reset at 00:00 UTC.");
    expect(h.chain.sent).toHaveLength(5);
    vi.setSystemTime(NOON + 12 * 3_600_000);
    expect((await h.relay(await h.close(alice))).status).toBe(200);
    expect((await h.relay(await h.open(carol))).status).toBe(200);
  });

  it("reserves once for requests made together", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    // Three different transactions opening one wallet's account, at once.
    const bodies = await Promise.all([20n, 21n, 22n].map((usdc) => h.open(alice, usdc * USDC)));
    const answers = await Promise.all(bodies.map((body) => h.relay(body)));
    expect(answers.map((response) => response.status).sort()).toEqual([200, 429, 429]);
    expect(h.chain.sent).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    // The same for the day's caps, across wallets.
    h.done();
    h = await harness({ RELAY_DAILY_OPENS: "1" });
    const wallets = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
    const opens = await Promise.all((await Promise.all(wallets.map((wallet) => h.open(wallet)))).map((body) => h.relay(body)));
    expect(opens.map((response) => response.status).sort()).toEqual([200, 429, 429]);
    expect(h.chain.sent).toHaveLength(1);
    h.done();
    h = await harness({ RELAY_DAILY_TX: "2" });
    const bob = await generateKeyPairSigner();
    expect((await h.relay(await h.open(bob))).status).toBe(200);
    const deposits = await Promise.all((await Promise.all([1n, 2n, 3n].map((usdc) => h.deposit(bob, usdc * USDC)))).map((body) => h.relay(body)));
    expect(deposits.map((response) => response.status).sort()).toEqual([200, 429, 429]);
    expect(h.chain.sent).toHaveLength(2);
  });

  it("frees the reservation when the send is refused", async () => {
    h = await harness({ RELAY_DAILY_OPENS: "1", RELAY_DAILY_TX: "1" });
    const [alice, bob] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    h.chain.refuse = 2;
    const refused = await h.relay(await h.open(alice));
    expect(refused.status).toBe(502);
    // What the program said, in the app's words; never the node's address.
    expect(await error(refused)).toBe("The account still holds cash, pool shares, a position or an unpaid withdrawal.");
    expect(h.rows()).toEqual([]);
    expect(await left(h)).toMatchObject({ opensLeftToday: 1, txLeftToday: 1 });
    // Bob's refusal does not cost Alice the day's only place, nor her own.
    expect((await h.relay(await h.open(bob))).status).toBe(502);
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
    expect((await h.relay(await h.open(bob))).status).toBe(429);
    // A node that is away refuses nothing: the answer is unknown, the place stays taken.
    h.done();
    h = await harness();
    h.chain.down = true;
    const away = await h.relay(await h.open(alice));
    expect(away.status).toBe(202);
    expect(h.rows()).toHaveLength(1);
    // It never landed. Once that can be known, the wallet's place is free again.
    h.chain.down = false;
    expect((await h.relay(await h.open(alice))).status).toBe(429);
    vi.setSystemTime(NOON + (STALE_AFTER_S + 1) * 1_000);
    expect((await h.relay(await h.open(alice))).status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
  });

  it("answers a replay of a sent transaction with the same signature and reserves nothing", async () => {
    h = await harness({ RELAY_DAILY_TX: "1" });
    const alice = await generateKeyPairSigner();
    const body = await h.open(alice);
    const first = await h.relay(body);
    const again = await h.relay(body);
    expect([first.status, again.status]).toEqual([200, 200]);
    const answer = await first.json();
    expect(await again.json()).toEqual(answer);
    expect(h.chain.sent).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    // The day is used up, and the replay is still answered: it asks for nothing new.
    expect((await h.relay(await h.deposit(alice))).status).toBe(429);
    expect(await (await h.relay(body)).json()).toEqual(answer);

    // An answer lost after forwarding: the row is counted, and its replay names the signature.
    h.done();
    h = await harness();
    h.chain.lose = true;
    const lost = await h.open(alice);
    const once = await h.relay(lost);
    expect(once.status).toBe(202);
    const { signature } = (await once.json()) as { signature: string };
    expect(h.chain.sent.map((sent) => sent.signature)).toEqual([signature]);
    expect(h.rows()).toEqual([{ owner: alice.address, kind: "open", day: DAY, signature, sent: 1 }]);
    expect(await left(h)).toMatchObject({ opensLeftToday: 4, txLeftToday: 199 });
    const twice = await h.relay(lost);
    expect([twice.status, await twice.json()]).toEqual([200, { signature, kind: "open+deposit" }]);
    expect(h.chain.sent).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    // A node that says the transaction is already on Solana has not refused it.
    h.chain.lose = false;
    h.chain.refuse = 1;
    h.chain.refusal = { code: -32002, message: "Transaction simulation failed: This transaction has already been processed", data: { err: "AlreadyProcessed" } };
    const landed = await h.relay(await h.deposit(alice));
    expect(landed.status).toBe(200);
    expect(h.rows().map((row) => row.sent)).toEqual([1, 1]);
  });

  it("gives no signature for a transaction that is still being sent", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    const body = await h.open(alice);
    const theirs = await relayerSignature(h, body);
    const release = h.hold();
    const first = h.relay(body);
    await h.sending(1);
    // The relayer has signed and the row holds the signature, but the node has not answered.
    expect(h.rows()).toEqual([{ owner: alice.address, kind: "open", day: DAY, signature: theirs, sent: 0 }]);
    const during = await Promise.all([h.relay(body), h.relay(body)]);
    for (const response of during) expect([response.status, await response.text()]).toEqual([202, "{}"]);
    release();
    const done = await first;
    expect([done.status, await done.json()]).toEqual([200, { signature: theirs, kind: "open+deposit" }]);
    // Sent once, signed once, one row; now that it is sent, a repeat names it.
    expect(h.chain.asked.filter((method) => method === "sendTransaction")).toHaveLength(1);
    expect(h.rows()).toEqual([{ owner: alice.address, kind: "open", day: DAY, signature: theirs, sent: 1 }]);
    expect(await (await h.relay(body)).json()).toEqual({ signature: theirs, kind: "open+deposit" });

    // A request cut off during its send leaves a row that stays counted and never names its signature.
    const bob = await generateKeyPairSigner();
    const cut = await h.deposit(bob);
    h.raw.prepare("INSERT INTO relays (id, owner, kind, day, created_at, signature, sent) VALUES (?, ?, 'deposit', ?, ?, ?, 0)").run(await rowId(wireOf(cut)), bob.address, DAY, NOON / 1000, await relayerSignature(h, cut));
    for (const after of [0, STALE_AFTER_S + 1]) {
      vi.setSystemTime(NOON + after * 1_000);
      const repeat = await h.relay(cut);
      expect([repeat.status, await repeat.text()]).toEqual([202, "{}"]);
    }
    expect(h.rows()).toHaveLength(2);
    expect(await left(h)).toMatchObject({ txLeftToday: 198 });
    expect(h.chain.sent).toHaveLength(1);
  });

  it("lets no signature out for a transaction the node refuses, so it cannot be landed outside the limits", async () => {
    h = await harness({ RELAY_DAILY_OPENS: "1" });
    const [mallory, bob] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    // An open whose deposit the wallet cannot cover yet: preflight will refuse it.
    const body = await h.open(mallory);
    const wanted = await relayerSignature(h, body);
    const said: string[] = [];
    const ask = async (response: Promise<Response>) => {
      const answer = await response;
      said.push(await answer.clone().text());
      return answer.status;
    };
    h.chain.refuse = 1;
    const release = h.hold();
    const first = ask(h.relay(body));
    await h.sending(1);
    // Asked again and again while the first is with the node, to collect the signature.
    expect(await Promise.all([1, 2, 3].map(() => ask(h.relay(body))))).toEqual([202, 202, 202]);
    release();
    expect(await first).toBe(502);
    // The refusal freed the row, and nothing that was said names the signature.
    expect(h.rows()).toEqual([]);
    h.chain.refuse = 1;
    expect(await ask(h.relay(body))).toBe(502);
    expect(said).toHaveLength(5);
    for (const text of said) expect(text).not.toContain(wanted);
    expect(said.filter((text) => text === "{}")).toHaveLength(3);
    expect(h.chain.sent).toEqual([]);
    expect(await left(h)).toMatchObject({ opensLeftToday: 1, txLeftToday: 200 });
    // With the wallet funded, the only way to land it is through the relayer, which counts it.
    const funded = await h.relay(body);
    expect([funded.status, await funded.json()]).toEqual([200, { signature: wanted, kind: "open+deposit" }]);
    expect(h.rows()).toEqual([{ owner: mallory.address, kind: "open", day: DAY, signature: wanted, sent: 1 }]);
    expect(await left(h)).toMatchObject({ opensLeftToday: 0, txLeftToday: 199 });
    expect((await h.relay(await h.open(bob))).status).toBe(429);
    expect(h.chain.sent).toHaveLength(1);
  });

  it("keeps one row per message, and never one row for two", async () => {
    h = await harness();
    const [alice, bob] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    const [one, two] = [await h.open(alice), await h.open(bob)];
    const ids = [await rowId(wireOf(one)), await rowId(wireOf(two))];
    // The whole SHA-256 of the message, in hex.
    const message = getTransactionDecoder().decode(wireOf(one)).messageBytes;
    expect(ids[0]).toBe(Buffer.from(await crypto.subtle.digest("SHA-256", Uint8Array.from(message))).toString("hex"));
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(ids[1]).not.toBe(ids[0]);
    // A row that only shares the first 48 bits is another transaction's: it answers for nothing here.
    const insert = h.raw.prepare("INSERT INTO relays (id, owner, kind, day, created_at, signature, sent) VALUES (?, ?, 'deposit', ?, ?, 'another-signature', 1)");
    insert.run(ids[0].slice(0, 12), bob.address, DAY, NOON / 1000);
    insert.run(String(Number.parseInt(ids[0].slice(0, 12), 16)), bob.address, DAY, NOON / 1000);
    const sent = await h.relay(one);
    expect(sent.status).toBe(200);
    const { signature } = (await sent.json()) as { signature: string };
    expect(signature).toBe(await relayerSignature(h, one));
    expect(h.chain.sent.map((entry) => entry.signature)).toEqual([signature]);
    expect((await h.relay(two)).status).toBe(200);
    expect(h.raw.prepare("SELECT id FROM relays WHERE sent = 1 AND signature <> 'another-signature' ORDER BY id").all().map((row) => row.id)).toEqual([...ids].sort());
    // The same message with other bytes where the relayer's signature goes is the same row.
    const garbled = wireOf(one);
    garbled.fill(7, 1, 65);
    expect(await rowId(garbled)).toBe(ids[0]);
    const repeat = await h.relay(JSON.stringify({ transaction: Buffer.from(garbled).toString("base64") }));
    expect([repeat.status, await repeat.json()]).toEqual([200, { signature, kind: "open+deposit" }]);
    expect(h.chain.sent).toHaveLength(2);
  });

  it("checks a login's transaction against the wallet Privy names", async () => {
    h = await harness({ PRIVY_APP_ID: "app-1", PRIVY_APP_SECRET: "privy-secret" });
    const [alice, mallory] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes as Uint8Array).toString("base64url");
    const claims = `${b64url(JSON.stringify({ alg: "ES256", kid: "k1" }))}.${b64url(JSON.stringify({ iss: "privy.io", aud: "app-1", sub: "did:privy:abc", exp: NOON / 1000 + 60 }))}`;
    const token = `${claims}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(claims))))}`;
    const asked: string[] = [];
    const privy = async (url: string, init?: RequestInit) => {
      asked.push(url);
      if (url.endsWith("/jwks.json")) return Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" }] });
      expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${btoa("app-1:privy-secret")}`);
      return Response.json({ linked_accounts: [{ type: "wallet", chain_type: "solana", wallet_client_type: "privy", address: alice.address }] });
    };
    const post = (body: string) => relayPost(new Request("https://buffer.ansht.in/api/relay", { method: "POST", headers: { authorization: `Bearer ${token}` }, body }), h.env, privy);
    // A login may open its account before it has anything to deposit.
    const bare = await post(await h.body(alice, [await h.program.openAccount({ payer: h.relayer, owner: alice.address })]));
    expect(bare.status).toBe(200);
    expect(((await bare.json()) as { kind: string }).kind).toBe("open");
    // Signed by another wallet than the login's.
    const other = await post(await h.open(mallory));
    expect(other.status).toBe(403);
    expect(await error(other)).toBe("Only the relayer and your own wallet may sign.");
    // The limits are the same.
    expect((await post(await h.open(alice))).status).toBe(429);
    expect(asked.filter((url) => url.includes("/users/"))).toHaveLength(3);
    expect(h.chain.sent).toHaveLength(1);
  });

  it("answers 503 in a sentence when the deployment has no database or no key", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    const body = await h.open(alice);
    const closed = { error: "The relayer is not open yet." };
    const cases: WorkerEnv[] = [
      { ASSETS: h.env.ASSETS } as WorkerEnv,
      without(h, "DB"),
      without(h, "RELAYER_KEYPAIR_JSON"),
      without(h, "NEXT_PUBLIC_BUFFER_PROGRAM_ID"),
      { ...h.env, RELAYER_KEYPAIR_JSON: "not a key" },
      { ...h.env, RELAYER_KEYPAIR_JSON: "[1,2,3]" },
    ];
    for (const env of cases) {
      const post = await h.fetch("/api/relay", { method: "POST", headers: { "content-type": "application/json" }, body }, env);
      expect(post.status).toBe(503);
      expect(await post.json()).toEqual(closed);
      const get = await h.fetch("/api/relay", {}, env);
      expect(get.status).toBe(503);
      expect(await get.json()).toEqual(closed);
      // The rest of the site does not need them.
      expect((await h.fetch("/positions", {}, env)).status).toBe(200);
      expect((await h.fetch("/api/config", {}, env)).status).toBe(200);
    }
    // Without the secret RPC address, the public one is used.
    expect((await h.fetch("/api/relay", {}, without(h, "L1_RPC_URL"))).status).toBe(200);
    // A database without its tables (migrations not applied) is a sentence too, not an exception.
    h.raw.exec("DROP TABLE relays");
    const broken = await h.relay(body);
    expect(broken.status).toBe(503);
    expect(await error(broken)).toBe("The relayer's limits could not be read. Try again shortly.");
    expect((await h.fetch("/api/relay")).status).toBe(503);
    expect(h.chain.sent).toEqual([]);
  });
});

describe("the Worker's routes", () => {
  it("takes a POST only where one is meant, from the site, of a transaction's size", async () => {
    h = await harness();
    const alice = await generateKeyPairSigner();
    const body = await h.open(alice);
    expect((await h.relay(body, { origin: "https://elsewhere.example" })).status).toBe(403);
    // No Origin at all is a script, not another site's page: it is checked like anyone.
    expect((await h.fetch("/api/relay", { method: "POST", body })).status).toBe(200);
    const big = JSON.stringify({ transaction: "A".repeat(6_000) });
    expect((await h.relay(big)).status).toBe(413);
    // Whatever the header claims.
    const lying = new Request("https://buffer.ansht.in/api/relay", { method: "POST", headers: { "content-length": "10" }, body: big });
    expect((await relayPost(lying, h.env)).status).toBe(413);
    for (const text of ["", "{}", "[]", "not json", JSON.stringify({ transaction: 7 }), JSON.stringify({ transaction: "A".repeat(1_700) }), JSON.stringify({ transaction: "***" })]) {
      expect((await h.relay(text)).status, text.slice(0, 30)).toBe(400);
    }
    expect((await h.relay(JSON.stringify({ transaction: "AQID" }))).status).toBe(403);
    expect(h.chain.sent).toHaveLength(1);

    for (const [path, method, allow] of [["/", "POST", "GET, HEAD"], ["/api/market", "POST", "GET, HEAD"], ["/api/config", "POST", "GET, HEAD"], ["/api/relay", "DELETE", "GET, HEAD, POST"], ["/api/faucet", "GET", "POST"]]) {
      const response = await h.fetch(path, { method });
      expect([path, response.status, response.headers.get("allow")]).toEqual([path, 405, allow]);
    }
    for (const path of ["/api", "/api/nothing", "/api/chart/TSLA", "/api/chart/DOGE", "/buy/TSLA", "/.env"]) expect((await h.fetch(path)).status, path).toBe(404);
  });

  it("takes a POST from its own pages, whatever name the server gives itself, and from no other site", async () => {
    h = await harness();
    const { sameSite } = await import("./env.ts");
    const from = (url: string, headers: Record<string, string>) => sameSite(new Request(url, { method: "POST", headers, body: "{}" }));
    // `next start -H 127.0.0.1` reports localhost for a page opened at 127.0.0.1: the Host header is what was asked.
    expect(from("http://localhost:3926/api/relay", { host: "127.0.0.1:3926", origin: "http://127.0.0.1:3926" })).toBe(true);
    expect(from("http://localhost:3926/api/relay", { host: "localhost:3926", origin: "http://localhost:3926" })).toBe(true);
    expect(from("http://localhost:3926/api/relay", { origin: "http://localhost:3926" })).toBe(true);
    // The two names are two origins: a page at one does not post to the other, nor to another port.
    expect(from("http://localhost:3926/api/relay", { host: "localhost:3926", origin: "http://127.0.0.1:3926" })).toBe(false);
    expect(from("http://localhost:3926/api/relay", { host: "127.0.0.1:3926", origin: "http://127.0.0.1:3927" })).toBe(false);
    // The hosted site: its own origin, by its Host or without one.
    expect(from("https://buffer.ansht.in/api/relay", { host: "buffer.ansht.in", origin: "https://buffer.ansht.in" })).toBe(true);
    expect(from("https://buffer.ansht.in/api/relay", { origin: "https://buffer.ansht.in" })).toBe(true);
    expect(from("https://buffer.ansht.in/api/relay", {})).toBe(true);
    // A foreign origin, a lookalike, plain http off this machine, a sandboxed frame, a loopback page.
    for (const origin of ["https://elsewhere.example", "https://buffer.ansht.in.elsewhere.example", "https://sub.buffer.ansht.in", "http://buffer.ansht.in", "null", "http://localhost:3926"]) {
      expect(from("https://buffer.ansht.in/api/relay", { host: "buffer.ansht.in", origin }), origin).toBe(false);
    }
    // Through the routes: the relayer and the faucet both refuse, before anything is read or reserved.
    const alice = await generateKeyPairSigner();
    const body = await h.open(alice);
    const post = (path: string, url: string, headers: Record<string, string>, text: string) => worker.fetch(new Request(url + path, { method: "POST", headers, body: text }), h.env);
    const local = { host: "127.0.0.1:3926", origin: "http://127.0.0.1:3926" };
    expect((await post("/api/relay", "http://localhost:3926", { ...local, origin: "https://elsewhere.example" }, body)).status).toBe(403);
    expect((await post("/api/faucet", "http://localhost:3926", { ...local, origin: "https://elsewhere.example" }, JSON.stringify({ owner: alice.address }))).status).toBe(403);
    expect(h.rows()).toEqual([]);
    expect(h.chain.asked).toEqual([]);
    expect((await post("/api/relay", "http://localhost:3926", local, body)).status).toBe(200);
    expect((await post("/api/faucet", "http://localhost:3926", local, JSON.stringify({ owner: alice.address }))).status).toBe(200);
  });

  it("serves the captured pages with a policy that reaches Solana and the rollup and nothing else", async () => {
    h = await harness();
    for (const [path, file] of [["/", "/index.html"], ["/buy/SOL", "/buy/SOL.html"], ["/buy/BTC", "/buy/BTC.html"], ["/how", "/how.html"], ["/status", "/status.html"], ["/earn", "/earn.html"], ["/positions", "/positions.html"], ["/docs", "/docs.html"]]) {
      const page = await h.fetch(path);
      expect([page.status, await page.text()]).toEqual([200, file]);
      expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self' https://rpc.magicblock.app https://devnet-as.magicblock.app;");
    }
    expect(await (await h.fetch("/earn", { headers: { RSC: "1" } })).text()).toBe("/earn.rsc");
    expect((await h.fetch("/earn", { headers: { RSC: "1", "Next-Router-Segment-Prefetch": "/_tree" } })).status).toBe(204);
  });

  it("answers an address that names no page with a 404 a person can read, and the way back", async () => {
    h = await harness();
    for (const path of ["/nope", "/buy/TSLA", "/buy/tsla", "/practice", "/buy/SOL/extra", "/.env"]) {
      const response = await h.fetch(path);
      const html = await response.text();
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 404, "text/html; charset=utf-8"]);
      expect(html).toContain("This page does not exist");
      expect(html).toContain('<a href="/">Go to the Buffer home page</a>');
      expect(html).toContain("Solana devnet · test tokens with no value");
      // It runs nothing and loads nothing from anywhere else.
      expect(html).not.toMatch(/<script|https?:\/\//);
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    // A path that fits a pattern and names no file is the same page, not an empty answer.
    const missing = { ...h.env, ASSETS: { fetch: async () => new Response(null, { status: 404 }) } };
    const chunk = await h.fetch("/_next/static/chunks/gone.js", {}, missing);
    expect([chunk.status, await chunk.text()]).toEqual([404, NOT_FOUND_PAGE]);
    const head = await h.fetch("/nope", { method: "HEAD" });
    expect([head.status, await head.text()]).toEqual([404, ""]);
  });

  it("sends an asset typed in another case to its page, and /buy to the list", async () => {
    h = await harness();
    for (const [path, to] of [["/buy/sol", "/buy/SOL"], ["/buy/Btc", "/buy/BTC"], ["/buy/btc/", "/buy/BTC"], ["/buy", "/"]]) {
      const response = await h.fetch(path, { redirect: "manual" });
      expect([path, response.status, response.headers.get("location")]).toEqual([path, 308, to]);
    }
    // The pages themselves are served, not redirected, and an asset that is not listed is not found.
    expect((await h.fetch("/buy/SOL", { redirect: "manual" })).status).toBe(200);
    expect((await h.fetch("/buy/doge", { redirect: "manual" })).status).toBe(404);
  });

  it("serves the icon at both addresses a browser asks for", async () => {
    h = await harness();
    for (const path of ["/icon.svg", "/favicon.ico"]) {
      const icon = await h.fetch(path);
      expect([path, icon.status, await icon.text(), icon.headers.get("content-type")]).toEqual([path, 200, "/icon.svg", "image/svg+xml"]);
    }
  });

  it("says what the deployment is, without a secret in it", async () => {
    h = await harness();
    const config = await h.fetch("/api/config");
    expect(await config.json()).toEqual({
      cluster: "devnet",
      programId: h.env.NEXT_PUBLIC_BUFFER_PROGRAM_ID,
      mint: h.env.NEXT_PUBLIC_BUFFER_MINT,
      validator: h.env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR,
      l1Rpc: "https://rpc.magicblock.app/devnet",
      erRpc: "https://devnet-as.magicblock.app",
      relayer: h.relayer,
      faucet: h.faucet,
    });
    const bare = await (await h.fetch("/api/config", {}, without(h, "RELAYER_KEYPAIR_JSON", "FAUCET_KEYPAIR_JSON"))).text();
    expect(JSON.parse(bare)).toMatchObject({ relayer: null, faucet: null });
    // Not the server's own RPC address, and no key.
    for (const text of [await (await h.fetch("/api/config")).text(), bare]) {
      expect(text).not.toContain("secret-path");
      expect(text).not.toContain(h.env.RELAYER_KEYPAIR_JSON!.slice(0, 40));
    }
  });

  it("passes on the service's report without its log", async () => {
    h = await harness();
    const feePayer = { paused: true, shortLamports: 1_000_000 };
    const checkpoint = { finishedAt: 1, everyS: 21_600, soonestS: 7_200, nextRoutineAt: 2, nextEarliestAt: 3, waiting: 1 };
    h.service = {
      body: { service: "bufferd", attribution: "Data by CoinGecko API", coingecko: { used: 9 }, streaming: false, edgeBps: 35, market: [{ asset: "SOL" }], quotes: [], feePayer, checkpoint, reporters: [{ asset: "SOL", status: { lastLandedAt: 5 } }], log: ["keeper: secret detail"], hedge: {} },
    };
    const response = await h.fetch("/api/service");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ attribution: "Data by CoinGecko API", edgeBps: 35, market: [{ asset: "SOL" }], quotes: [], feePayer, checkpoint, reporters: [{ asset: "SOL", status: { lastLandedAt: 5 } }] });
    for (const body of [null, "down", [1]]) {
      h.service = body === null ? null : { body };
      const away = await h.fetch("/api/service");
      expect(away.status).toBe(502);
      expect(await error(away)).toBe("The service did not answer. Try again shortly.");
    }
    expect((await h.fetch("/api/service", {}, without(h, "BUFFERD_STATUS_URL"))).status).toBe(503);
  });
});

describe("outside Cloudflare", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("serves the same handlers from the Next.js routes, with the limits in memory", async () => {
    const { local } = await import("./local.ts");
    const env = local();
    // One database for the life of the process, made from the Worker's migration.
    expect(local().DB).toBe(env.DB);
    expect(await env.DB!.prepare("SELECT (SELECT COUNT(*) FROM relays WHERE day = ?) AS relays, (SELECT COUNT(*) FROM grants WHERE day = ?) AS grants").bind("x", "x").first()).toEqual({ relays: 0, grants: 0 });

    const relay = await import("../app/api/relay/route.ts");
    const config = await import("../app/api/config/route.ts");
    const faucet = await import("../app/api/faucet/route.ts");
    for (const name of ["RELAYER_KEYPAIR_JSON", "FAUCET_KEYPAIR_JSON", "NEXT_PUBLIC_ENABLE_FAUCET"]) vi.stubEnv(name, "");
    // No keys in this process: closed, in a sentence, and the configuration names no one.
    const closed = await relay.GET();
    expect([closed.status, await closed.json()]).toEqual([503, { error: "The relayer is not open yet." }]);
    expect((await relay.POST(new Request("http://localhost/api/relay", { method: "POST", body: "{}" }))).status).toBe(503);
    expect(await (await config.GET()).json()).toMatchObject({ relayer: null, faucet: null });
    expect((await faucet.POST(new Request("http://localhost/api/faucet", { method: "POST", body: "{}" }))).status).toBe(404);

    // With the public values and a key in the environment, the routes are open.
    const { PROGRAM, MINT, VALIDATOR, secretKey } = await import("./harness.ts");
    const values = { NEXT_PUBLIC_CLUSTER: "devnet", NEXT_PUBLIC_BUFFER_PROGRAM_ID: PROGRAM, NEXT_PUBLIC_BUFFER_MINT: MINT, NEXT_PUBLIC_MAGICBLOCK_VALIDATOR: VALIDATOR, NEXT_PUBLIC_L1_RPC_URL: "http://127.0.0.1:9", RELAYER_KEYPAIR_JSON: await secretKey() };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    const open = await relay.GET();
    expect(open.status).toBe(200);
    expect(await open.json()).toMatchObject({ opensLeftToday: 5, txLeftToday: 200 });
  });
});
