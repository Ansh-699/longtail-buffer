/**
 * Thirty days of an asset's prices for the sparkline, from the market
 * cache the Worker also serves (`deploy/cloudflare/market.ts`): the key
 * stays on the server and a chart request adds no provider call.
 */
import { local } from "../../../../worker/local.ts";
import { chartGet } from "../../../../worker/reads.ts";

export const GET = async (_request: Request, { params }: { params: Promise<{ asset: string }> }) => chartGet((await params).asset, local());
