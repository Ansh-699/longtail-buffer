/**
 * The relayer, as `next dev` and `next start` serve it. The hosted site
 * serves the same handlers from the Cloudflare Worker (`worker/index.ts`).
 *
 * `GET` answers `{relayer, opensLeftToday, txLeftToday}`. `POST
 * { transaction }` co-signs and sends a transaction `worker/relay.ts`
 * accepts, within the limits of `worker/relayer.ts`.
 */
import { local } from "../../../worker/local.ts";
import { relayGet, relayPost } from "../../../worker/relayer.ts";

export const GET = () => relayGet(local());

// `fetch` is how a login is checked with Privy; a wallet needs no login.
export const POST = (request: Request) => relayPost(request, local(), fetch);
