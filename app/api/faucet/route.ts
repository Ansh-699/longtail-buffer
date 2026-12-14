/**
 * The devnet faucet, as `next dev` and `next start` serve it. The hosted
 * site serves the same handler from the Cloudflare Worker
 * (`worker/index.ts`). `POST { owner }` transfers 1,000 test USDC from the
 * faucet's reserve (`worker/faucet.ts`).
 */
import { faucetPost } from "../../../worker/faucet.ts";
import { local } from "../../../worker/local.ts";

export const POST = (request: Request) => faucetPost(request, local());
