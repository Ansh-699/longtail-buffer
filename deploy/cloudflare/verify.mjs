// A read-only check of the hosted site: it asks, and sends nothing that
// costs the relayer or the faucet anything. Three of its requests are POSTs
// to routes that must refuse them with 405.
//
//   node verify.mjs [origin] [--read-only]
//
// The origin defaults to https://buffer.ansht.in. With --read-only the
// relayer and the faucet are not expected to be open yet (the Worker was
// deployed before its database and its keys): what they answer is printed
// and not judged.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const readOnly = args.includes("--read-only");
const origin = (args.find((arg) => !arg.startsWith("--")) ?? "https://buffer.ansht.in").replace(/\/$/, "");
const PAGES = ["/", "/buy/SOL", "/buy/BTC", "/how", "/status", "/earn", "/positions", "/docs"];
const NOTICE = "Solana devnet";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** A reporter that has landed nothing for this long is not posting. */
const REPORTER_SILENCE_S = 30;

const build = Object.fromEntries(
  readFileSync(new URL("./devnet.env", import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
);

let failed = 0;
const report = (ok, what) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
};
const get = (path, init = {}) => fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
const json = async (response) => response.json().catch(() => null);

for (const path of PAGES) {
  const page = await get(path);
  const html = await page.text();
  report(page.status === 200 && (page.headers.get("content-type") ?? "").startsWith("text/html"), `${path} is a page (${page.status})`);
  report(html.includes(NOTICE), `${path} says "${NOTICE}"`);
  report(!/practice/i.test(html), `${path} does not mention a practice mode`);
  // The hosted service reads no on-chain price, so no page may credit GeckoTerminal; and buying is not "no fee or premium".
  report(!/GeckoTerminal|geckoterminal\.com/.test(html), `${path} does not credit GeckoTerminal`);
  report(!/no fee or premium/i.test(html), `${path} does not say "no fee or premium"`);
  report(/<link[^>]*rel="icon"[^>]*href="\/icon\.svg/.test(html), `${path} links its icon`);
  const policy = page.headers.get("content-security-policy") ?? "";
  report(policy.includes("connect-src 'self' https://rpc.magicblock.app https://devnet-as.magicblock.app;"), `${path} may reach Solana and the rollup, and nothing else`);
  const payload = await get(path, { headers: { RSC: "1" } });
  report(payload.status === 200 && (payload.headers.get("content-type") ?? "").startsWith("text/x-component"), `${path} has its navigation payload (${payload.status})`);
}

const config = await get("/api/config");
const named = (await json(config)) ?? {};
report(config.status === 200, `/api/config answers (${config.status})`);
for (const [field, name] of [["cluster", "NEXT_PUBLIC_CLUSTER"], ["programId", "NEXT_PUBLIC_BUFFER_PROGRAM_ID"], ["mint", "NEXT_PUBLIC_BUFFER_MINT"], ["validator", "NEXT_PUBLIC_MAGICBLOCK_VALIDATOR"], ["l1Rpc", "NEXT_PUBLIC_L1_RPC_URL"], ["erRpc", "NEXT_PUBLIC_ER_RPC_URL"]]) {
  report(named[field] === build[name], `/api/config ${field} is devnet.env's ${name} (${named[field]})`);
}

const service = await get("/api/service");
const status = (await json(service)) ?? {};
report(service.status === 200, `/api/service answers (${service.status})`);
report(!("log" in status) && !("coingecko" in status), "/api/service keeps the service's log and budget to itself");
// The Worker's clock, so this machine's cannot make a live service look silent.
const stamped = Date.parse(service.headers.get("date") ?? "");
const now = Math.floor((Number.isFinite(stamped) ? stamped : Date.now()) / 1000);
const ages = (Array.isArray(status.reporters) ? status.reporters : []).map((reporter) => [reporter?.asset, Number.isFinite(reporter?.status?.lastLandedAt) ? now - reporter.status.lastLandedAt : null]);
report(ages.some(([, age]) => age !== null && age <= REPORTER_SILENCE_S), `a reporter landed a price within ${REPORTER_SILENCE_S} s (${ages.map(([asset, age]) => `${asset}: ${age === null ? "never" : age + " s ago"}`).join(", ") || "no reporter"})`);
report(typeof status.feePayer?.paused === "boolean", `/api/service says whether the fee payer is paused (${status.feePayer?.paused})`);

const market = await get("/api/market");
const quotes = await market.text();
report(market.status === 200 && /CoinGecko/.test(quotes), `/api/market answers with its attribution (${market.status})`);
report(!/x-cg-pro-api-key|COINGECKO_API_KEY|CG-[A-Za-z0-9]{20}/i.test(quotes), "/api/market carries no key");
report(!/TSLA|tesla/i.test(quotes), "/api/market lists no Tesla");
const chart = await get("/api/chart/SOL");
const drawn = (await json(chart)) ?? {};
report(chart.status === 200 && Array.isArray(drawn.points) && drawn.points.length >= 29 && /CoinGecko/.test(drawn.attribution ?? ""), `/api/chart/SOL has a month of points and its attribution (${chart.status})`);

const relay = await get("/api/relay");
const relayer = (await json(relay)) ?? {};
const faucet = await get("/api/faucet");
if (readOnly) {
  console.log(`skip  the relayer is not judged: GET /api/relay answered ${relay.status} ${JSON.stringify(relayer)}`);
  console.log(`skip  the faucet is not judged: /api/config names ${named.faucet ?? "none"}`);
} else {
  report(relay.status === 200 && ADDRESS.test(relayer.relayer ?? ""), `GET /api/relay names the relayer (${relay.status} ${relayer.relayer ?? relayer.error})`);
  report(relayer.relayer === named.relayer, "/api/config names the same relayer");
  report(Number.isInteger(relayer.opensLeftToday) && Number.isInteger(relayer.txLeftToday), `GET /api/relay says what is left today (${relayer.opensLeftToday} accounts, ${relayer.txLeftToday} transactions)`);
  report(ADDRESS.test(named.faucet ?? ""), `/api/config names the faucet (${named.faucet})`);
}
// Asking the faucet is a POST; a GET is refused and gives nothing out.
report(faucet.status === 405, `GET /api/faucet is refused (${faucet.status})`);

for (const [path, expected] of [["/buy/TSLA", 404], ["/api/chart/TSLA", 404], ["/.env", 404], ["/api/nothing", 404]]) {
  const response = await get(path);
  report(response.status === expected, `${path} answers ${expected} (${response.status})`);
}
// An address that names no page is a 404 a person can read; an asset in lower case goes to its page; the icon is served.
const lost = await get("/no-such-page");
const lostHtml = await lost.text();
report(lost.status === 404 && (lost.headers.get("content-type") ?? "").startsWith("text/html") && lostHtml.includes('<a href="/">'), `/no-such-page is a 404 page with a link home (${lost.status}, ${lostHtml.length} bytes)`);
const lower = await get("/buy/sol");
report(lower.status === 308 && lower.headers.get("location") === "/buy/SOL", `/buy/sol is sent to /buy/SOL (${lower.status} ${lower.headers.get("location")})`);
const icon = await get("/favicon.ico");
report(icon.status === 200 && (icon.headers.get("content-type") ?? "").startsWith("image/svg+xml"), `/favicon.ico is the icon (${icon.status} ${icon.headers.get("content-type")})`);
const segment = await get("/earn", { headers: { RSC: "1", "Next-Router-Segment-Prefetch": "/_tree" } });
report(segment.status === 204, `a segment prefetch is declined (${segment.status})`);
// A POST where none is meant: refused by its method, before anything is read.
for (const path of ["/", "/api/market", "/api/config"]) {
  const response = await get(path, { method: "POST" });
  report(response.status === 405, `POST ${path} is refused (${response.status})`);
}

// What the limits allow in a day, at what the cluster charges today. Rent is
// asked of the cluster, never assumed. Printed for the operator, not judged.
try {
  const { vars } = JSON.parse(readFileSync(new URL("./wrangler.json", import.meta.url), "utf8"));
  const cluster = async (method, params) => {
    const answer = await (await fetch(named.l1Rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) })).json();
    if (answer.result === undefined) throw new Error(answer.error?.message ?? method);
    return answer.result;
  };
  const { address } = await import("@solana/kit");
  const { delegationPdas } = await import("rollup-kit-web");
  const { BufferProgram, LAYOUTS, decodeReceipt } = await import("../../clients/buffer/src/index.ts");
  const lamports = (n) => `${n.toLocaleString("en-US")} lamports`;
  const SIGNATURE = 5_000; // The base fee of one signature. The relayer accepts no instruction that adds to it.
  const token = await cluster("getMinimumBalanceForRentExemption", [165]);
  const sizes = [LAYOUTS.Receipt.size, LAYOUTS.User.size, LAYOUTS.Ticket.size];
  const own = (await Promise.all(sizes.map((size) => cluster("getMinimumBalanceForRentExemption", [size])))).reduce((sum, rent) => sum + rent, 0);
  // The delegation program funds its own records at its own rate: read them off an account that is open.
  let records = null;
  const [held] = await cluster("getProgramAccounts", [named.programId, { encoding: "base64", filters: [{ dataSize: LAYOUTS.Receipt.size }] }]);
  if (held) {
    const program = await BufferProgram.at(address(named.programId), address(named.mint), address(named.validator));
    const { user, ticket } = await program.user(decodeReceipt(new Uint8Array(Buffer.from(held.account.data[0], "base64"))).owner);
    const keys = (await Promise.all([user, ticket].map((account) => delegationPdas(account, program.program)))).flatMap(({ record, metadata }) => [record, metadata]);
    const { value } = await cluster("getMultipleAccounts", [keys, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    if (value.every(Boolean)) records = value.reduce((sum, account) => sum + account.lamports, 0);
  }
  const open = own + (records ?? 0);
  const [opens, tx, grants] = [vars.RELAY_DAILY_OPENS, vars.RELAY_DAILY_TX, vars.FAUCET_DAILY_GRANTS].map(Number);
  console.log(`info  rent today: a token account ${lamports(token)}; an open account ${lamports(open)} (its three accounts ${lamports(own)}, the delegation records ${records === null ? "not measured: no account is open and delegated" : lamports(records)})`);
  console.log(`info  the relayer, per UTC day at most: ${lamports(tx * 2 * SIGNATURE)} of fees spent (${tx} transactions) and ${lamports(opens * open)} of rent held in ${opens} new accounts until they are closed`);
  console.log(`info  the faucet, per UTC day at most: ${lamports(grants * (token + SIGNATURE))} (${grants} grants), of which ${lamports(grants * token)} is rent a recipient can keep by closing the token account, and ${(grants * 1_000).toLocaleString("en-US")} test USDC`);
} catch (error) {
  console.log(`skip  the day's cost was not worked out: ${error instanceof Error ? error.message : error}`);
}

console.log(failed ? `FAIL  ${failed} check(s) failed on ${origin}` : `PASS  ${origin}${readOnly ? " (read-only: relayer and faucet not judged)" : ""}`);
process.exit(failed ? 1 : 0);
