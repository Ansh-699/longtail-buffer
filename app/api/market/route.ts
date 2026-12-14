import { quotes } from "../../../deploy/cloudflare/market.ts";

export function GET() {
  return quotes(process.env.COINGECKO_API_KEY);
}
