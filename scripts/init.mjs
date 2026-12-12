// Initialises a deployed program: config, roles, the two assets, the
// delegated singletons, the first top-up of the fee payer, and the board.
//
//   node scripts/init.mjs                         # dry run: prints every instruction
//   node scripts/init.mjs --send --program <id> --mint <usdc mint> --validator <magicblock validator> \
//        --keypair <admin.json> --keeper <keeper.json> --reporter <address> --guardian <address> --treasury <address> \
//        [--payer-float <lamports, default 250000000>]
//
// --keypair must be the program's upgrade authority: InitConfig passes the
// program's ProgramData account and the program accepts no other signer.
//
// Never run by anything in this repository. Not yet run against a cluster.
import { address } from "@solana/kit";
import { topUp } from "rollup-kit-web";
import { accountBytes, rpcFor, send } from "rollup-kit-web/scripts";

import { CONSTANTS } from "../clients/buffer/src/index.ts";
import { initBoard, scriptBanner, setup, signer, USDC, waitFor, ZERO } from "./common.mjs";

const { o, program } = await setup({ reporter: undefined, guardian: undefined, treasury: undefined, "protocol-fee-bps": "10", "exit-spread-bps": "50", "util-max-bps": "8000", "withdraw-fee": "0", "redeem-delay-s": "86400", "payer-float": "250000000" });
scriptBanner(o, `Initialise Buffer ${program.program}`);
const admin = await signer(o, "keypair", o.keypair);
const keeper = await signer(o, "keeper");
const other = (name) => (o[name] ? address(o[name]) : admin.address);
const settings = {
  protocolFeeBps: Number(o["protocol-fee-bps"]),
  exitSpreadBps: Number(o["exit-spread-bps"]),
  utilMaxBps: Number(o["util-max-bps"]),
  withdrawFee: BigInt(o["withdraw-fee"]),
  redeemDelayS: Number(o["redeem-delay-s"]),
};
const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];

await send(o, l1, "InitConfig", [program.initConfig({ admin: admin.address, settings })], admin);
await send(
  o,
  l1,
  "SetRoles",
  [program.setRoles({ admin: admin.address, newAdmin: ZERO, guardian: other("guardian"), reporters: [other("reporter"), ZERO], keeper: keeper.address, treasury: other("treasury"), settings })],
  admin,
);
// The per-series limit is the admin's ceiling; the keeper lists far less
// (see services/bufferd/src/risk.rs).
for (const [asset, maxCapBps] of [
  [0, 3_000],
  [1, 2_000],
]) {
  await send(o, l1, `SetAsset ${asset}`, [program.setAsset({ admin: admin.address, asset, enabled: 1, settleSource: 0, maxCapBps, maxSeriesNotional: 250_000n * USDC })], admin);
}
// Creates and delegates the checkpoint account (which takes
// SPONSOR_LAMPORTS into the rollup), the pool and the series table.
console.log(`  the admin also pays ${CONSTANTS.SPONSOR_LAMPORTS} lamports into the checkpoint account for the board and the cranks`);
await send(o, l1, "InitSingletons", [await program.initSingletons({ admin: admin.address })], admin);
// The checkpoint account pays every commit in the rollup, and one holding
// only what it was created with cannot commit at all (the transaction
// fails with InsufficientFundsForRent). So the first top-up is part of
// initialisation; bufferd's keeper keeps it above PAYER_MIN_LAMPORTS after.
if (program.rollup) {
  const amount = BigInt(o["payer-float"]);
  const checkpoint = () => accountBytes(er, program.pdas.checkpoint);
  const before = o.send ? await waitFor("checkpoint delegation in the rollup", async () => {
    const account = await checkpoint();
    return account?.owner === program.program && account;
  }) : null;
  await send(o, l1, "TopUp the fee payer (checkpoint account)", [await topUp(admin.address, program.pdas.checkpoint, amount)], admin);
  if (o.send) {
    await waitFor("the checkpoint top-up in the rollup", async () => (await checkpoint())?.lamports >= before.lamports + amount);
    for (const key of ["pool", "series"]) {
      await waitFor(`${key} delegation in the rollup`, async () => (await accountBytes(er, program.pdas[key]))?.owner === program.program);
    }
  }
}
// In the rollup, once the delegation has been picked up: the board at a
// fresh nonce, which the checkpoint account keeps.
await initBoard(o, er, program, keeper);
