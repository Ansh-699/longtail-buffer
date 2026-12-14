import { address, generateKeyPairSigner } from "@solana/kit";
import { ATA_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, ataPda } from "rollup-kit-web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { inputs } from "../clients/buffer/fixtures/buffer.json";
import { GRANT, faucetPost } from "./faucet.ts";
import { MINT, NOON, USDC, error, harness, type Harness } from "./harness.ts";
import type { WorkerEnv } from "./index.ts";
import { STALE_AFTER_S } from "./relayer.ts";

let h: Harness;
afterEach(() => h?.done());

const wallet = async () => (await generateKeyPairSigner()).address;
const without = (h: Harness, ...names: (keyof WorkerEnv)[]) => Object.fromEntries(Object.entries(h.env).filter(([name]) => !names.includes(name as keyof WorkerEnv))) as unknown as WorkerEnv;

describe("the faucet", () => {
  it("transfers 1,000 test USDC from its own reserve: no mint, no transfer of SOL", async () => {
    h = await harness();
    const alice = await wallet();
    const [token, reserve] = [await ataPda(alice, MINT), await ataPda(h.faucet, MINT)];
    const response = await h.grant(alice);
    expect(response.status).toBe(200);
    const { signature, amount } = (await response.json()) as { signature: string; amount: string };
    expect(amount).toBe("1000000000");
    expect(GRANT).toBe(1_000n * USDC);

    // One transaction, paid and signed by the faucet alone.
    expect(h.chain.sent).toHaveLength(1);
    const sent = h.chain.sent[0];
    expect(sent).toMatchObject({ signature, feePayer: h.faucet, signers: [h.faucet] });
    const [create, transfer] = sent.instructions;
    expect(sent.instructions).toHaveLength(2);
    // The wallet's token account, made if it is not there (`CreateIdempotent`), at the faucet's cost.
    expect(create.programAddress).toBe(ATA_PROGRAM_ID);
    expect(Array.from(create.data ?? [])).toEqual([1]);
    expect(create.accounts?.map((meta) => meta.address)).toEqual([h.faucet, token, alice, MINT, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID]);
    // SPL `Transfer` (3) of the grant, from the faucet's token account, by the faucet.
    expect(transfer.programAddress).toBe(TOKEN_PROGRAM_ID);
    expect(Array.from(transfer.data ?? [])).toEqual([3, 0, 202, 154, 59, 0, 0, 0, 0]);
    expect(transfer.accounts?.map((meta) => meta.address)).toEqual([reserve, token, h.faucet]);
    // Never `MintTo` (7) or `MintToChecked` (14): the mint is not even writable. And no System transfer: the
    // only lamports that leave the faucet are the fee and the rent of the wallet's new token account.
    expect(sent.instructions.some((ix) => ix.programAddress === TOKEN_PROGRAM_ID && [7, 14].includes(ix.data?.[0] ?? -1))).toBe(false);
    expect(sent.instructions.some((ix) => ix.programAddress === SYSTEM_PROGRAM_ID)).toBe(false);
    expect(sent.instructions.flatMap((ix) => ix.accounts ?? []).find((meta) => meta.address === MINT)?.role).toBe(0);

    expect(h.chain.tokens.get(token)).toBe(GRANT);
    expect(h.chain.tokens.get(reserve)).toBe(99_000n * USDC);
    expect(h.grants()).toEqual([{ owner: alice, day: "2026-12-14", signature }]);
  });

  it("gives a wallet one grant a day", async () => {
    h = await harness();
    const alice = await wallet();
    const token = await ataPda(alice, MINT);
    expect((await h.grant(alice)).status).toBe(200);
    // Holding it: refused for that, whatever the day.
    const holding = await h.grant(alice);
    expect(holding.status).toBe(429);
    // Spent (deposited): still one a day, said without asking Solana anything.
    h.chain.tokens.set(token, 0n);
    const asked = h.chain.asked.length;
    const again = await h.grant(alice);
    expect(again.status).toBe(429);
    expect(await error(again)).toBe("This wallet has had today's test USDC. Come back after 00:00 UTC.");
    expect(h.chain.asked).toHaveLength(asked);
    vi.setSystemTime(NOON + 12 * 3_600_000 - 1_000);
    expect((await h.grant(alice)).status).toBe(429);
    vi.setSystemTime(NOON + 12 * 3_600_000);
    expect((await h.grant(alice)).status).toBe(200);
    expect(h.chain.sent).toHaveLength(2);
    // Two requests at once are one grant.
    const bob = await wallet();
    const both = await Promise.all([h.grant(bob), h.grant(bob)]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 429]);
    expect(h.chain.sent).toHaveLength(3);
    expect(h.chain.tokens.get(await ataPda(bob, MINT))).toBe(GRANT);
  });

  it("refuses a wallet that already holds 1,000 test USDC", async () => {
    h = await harness();
    const alice = await wallet();
    h.chain.tokens.set(await ataPda(alice, MINT), GRANT);
    const response = await h.grant(alice);
    expect(response.status).toBe(429);
    expect(await error(response)).toBe("This wallet already holds test USDC.");
    expect(h.grants()).toEqual([]);
    expect(h.chain.sent).toEqual([]);
    // One atom short of it is not holding it.
    h.chain.tokens.set(await ataPda(alice, MINT), GRANT - 1n);
    expect((await h.grant(alice)).status).toBe(200);
  });

  it("stops at the day's grants, also for requests made together", async () => {
    h = await harness({ FAUCET_DAILY_GRANTS: "2" });
    const wallets = await Promise.all([1, 2, 3, 4].map(wallet));
    const answers = await Promise.all(wallets.slice(0, 3).map((owner) => h.grant(owner)));
    expect(answers.map((response) => response.status).sort()).toEqual([200, 200, 429]);
    const late = await h.grant(wallets[3]);
    expect(late.status).toBe(429);
    expect(await error(late)).toBe("Today's 2 grants of test USDC are taken. The faucet opens again at 00:00 UTC.");
    expect(h.chain.sent).toHaveLength(2);
    vi.setSystemTime(NOON + 12 * 3_600_000);
    expect((await h.grant(wallets[3])).status).toBe(200);
  });

  it("says so when its reserve is under one grant", async () => {
    h = await harness();
    const alice = await wallet();
    h.chain.tokens.set(await ataPda(h.faucet, MINT), GRANT - 1n);
    const empty = await h.grant(alice);
    expect(empty.status).toBe(503);
    expect(await error(empty)).toBe("The faucet is empty.");
    // No token account at all is empty too.
    h.chain.tokens.clear();
    expect(await error(await h.grant(alice))).toBe("The faucet is empty.");
    expect(h.grants()).toEqual([]);
    expect(h.chain.sent).toEqual([]);
    h.chain.tokens.set(await ataPda(h.faucet, MINT), GRANT);
    expect((await h.grant(alice)).status).toBe(200);
  });

  it("frees the grant when the send is refused, and keeps it when the answer is lost", async () => {
    h = await harness({ FAUCET_DAILY_GRANTS: "1" });
    const [alice, bob] = [await wallet(), await wallet()];
    h.chain.refuse = 1;
    const refused = await h.grant(alice);
    expect(refused.status).toBe(502);
    expect(await error(refused)).toBe("The faucet could not send. Try again.");
    expect(h.grants()).toEqual([]);
    // A node that is away while Solana is read: nothing is reserved.
    h.chain.down = true;
    expect((await h.grant(alice)).status).toBe(503);
    expect(h.grants()).toEqual([]);
    h.chain.down = false;
    // Forwarded, the answer lost: it may land, so it stays counted.
    h.chain.lose = true;
    expect((await h.grant(alice)).status).toBe(202);
    h.chain.lose = false;
    expect(h.grants()).toHaveLength(1);
    expect((await h.grant(bob)).status).toBe(429);
    // A reservation that was never signed is dropped once it is stale.
    vi.setSystemTime(NOON + 12 * 3_600_000);
    h.raw.prepare("INSERT INTO grants (owner, day, created_at, signature) VALUES (?, '2026-12-15', ?, NULL)").run(alice, NOON / 1000 + 12 * 3_600);
    expect((await h.grant(bob)).status).toBe(429);
    vi.setSystemTime(NOON + 12 * 3_600_000 + (STALE_AFTER_S + 1) * 1_000);
    expect((await h.grant(bob)).status).toBe(200);
  });

  it("is there only on devnet, switched on, with a database and a key", async () => {
    h = await harness();
    const alice = await wallet();
    // Off, or another cluster: there is no such route, and nothing is asked of anyone.
    for (const env of [{ ...h.env, NEXT_PUBLIC_ENABLE_FAUCET: "0" }, without(h, "NEXT_PUBLIC_ENABLE_FAUCET"), { ...h.env, NEXT_PUBLIC_CLUSTER: "mainnet" }]) {
      const off = await h.grant(alice, env);
      expect(off.status).toBe(404);
      expect(await error(off)).toBe("There is no faucet on this cluster.");
    }
    // Deployed before its database or its key exist.
    for (const env of [without(h, "DB"), without(h, "FAUCET_KEYPAIR_JSON"), { ...h.env, FAUCET_KEYPAIR_JSON: "invalid" }, without(h, "NEXT_PUBLIC_BUFFER_MINT")]) {
      const closed = await h.grant(alice, env);
      expect(closed.status).toBe(503);
      expect(await error(closed)).toBe("The faucet is not open yet.");
    }
    expect(h.chain.asked).toEqual([]);
    // Configured as devnet but pointed at another chain: its genesis hash says so.
    h.chain.genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2QGc";
    const mainnet = await h.grant(alice);
    expect(mainnet.status).toBe(403);
    expect(await error(mainnet)).toBe("The faucet requires Solana devnet.");
    expect(h.chain.asked).toEqual(["getGenesisHash"]);
    expect(h.grants()).toEqual([]);

    h.chain.genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
    for (const body of ["", "{}", JSON.stringify({ owner: 7 }), JSON.stringify({ owner: "not an address" })]) {
      const named = await h.fetch("/api/faucet", { method: "POST", body });
      expect(named.status, body).toBe(400);
    }
    expect((await h.fetch("/api/faucet", { method: "POST", headers: { origin: "https://elsewhere.example" }, body: JSON.stringify({ owner: alice }) })).status).toBe(403);
    expect((await h.fetch("/api/faucet", { method: "POST", body: JSON.stringify({ owner: alice, pad: "x".repeat(6_000) }) })).status).toBe(413);
    // The handler as the Next.js route calls it, with the fixture wallet.
    const direct = await faucetPost(new Request("http://localhost/api/faucet", { method: "POST", body: JSON.stringify({ owner: inputs.owner }) }), h.env);
    expect(direct.status).toBe(200);
    expect(h.chain.tokens.get(await ataPda(address(inputs.owner), MINT))).toBe(GRANT);
  });
});
