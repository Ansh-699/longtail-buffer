/**
 * What the pages may and may not say, read from the source so it runs
 * without a server (`scripts/check-quotes.mjs` checks the same sentences in
 * Chrome). Each case is a sentence an audit found untrue or easy to misread.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");
function sources(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
  });
}
const PAGES = [...sources("app"), ...sources("components")];

describe("wording", () => {
  it("never says buying has no fee or premium, and says what is true where a visitor decides", () => {
    for (const file of PAGES) expect(read(file), file).not.toMatch(/no fee or premium|pay no fee|no premium|free of charge/i);
    // The explainer's table, the purchase card and the exit button each carry the sentence the model writes.
    expect(read("components/payoff.tsx")).toContain("{pricingNote(spread)}");
    expect(read("app/buy/[asset]/page.tsx")).toContain("{pricingNote(base?.config?.exitSpreadBps)}");
    // Under it the purchase card gives the two caps as figures, from the service's reading and the board.
    expect(read("app/buy/[asset]/page.tsx")).toContain("capsLine(service.status?.quotes, listing, quoted.bufferBps, quoted.capBps)");
    expect(read("app/buy/[asset]/page.tsx")).toContain('{caps && <p className="muted" style={{ margin: 0 }}>{caps}</p>}');
    expect(read("app/positions/page.tsx")).toContain("{exitNote(base?.config?.exitSpreadBps)}");
    // Where a fee is named, it is the network's: the sponsor or the rollup, never "no fee" alone.
    for (const file of PAGES) for (const hit of read(file).match(/\bno (network )?fee\b/gi) ?? []) expect(hit.toLowerCase(), file).toBe("no network fee");
  });

  it("names the buffer as what it absorbs, never as protection down to a level", () => {
    for (const file of PAGES) expect(read(file), file).not.toMatch(/Protected to|guarantee/i);
    const buy = read("app/buy/[asset]/page.tsx");
    expect(buy).toContain('<span className="muted">Loss buffer</span>');
    expect(buy).toContain("{bufferSentence(bufferBps)}");
    // No minus sign in front of the buffer: "-10%" reads as the worst loss.
    for (const file of PAGES) expect(read(file), file).not.toMatch(/-\{pct\((view\.)?bufferBps\)\}/);
  });

  it("writes a dollar sign only before a price or the calculator's hypothetical $100", () => {
    const allowed = /price|strike|atoms/i;
    for (const file of PAGES) {
      const source = read(file);
      for (const [, argument] of [...source.matchAll(/\$\{usd\(([^)]*)\)/g), ...source.matchAll(/"\$" ?\+ ?usd\(([^)]*)\)/g)]) {
        expect(allowed.test(argument), `${file}: a dollar sign before usd(${argument})`).toBe(true);
      }
      // Outside comments, the token is named as the config names it ("test USDC" on devnet), never as plain USDC.
      const shown = source.replace(/\/\*[^]*?\*\//g, "").replace(/\/\/.*$/gm, "").replace(/test USDC/gi, "");
      expect(shown.match(/.{0,30}\bUSDC\b.{0,10}/g) ?? [], file).toEqual([]);
    }
    expect(read("features/buffer/config.ts")).toContain('BUFFER_CONFIG.cluster === "mainnet" ? "USDC" : "test USDC"');
    expect(read("components/ui.tsx")).toContain("{tokens(cash)}");
    const positions = read("app/positions/page.tsx");
    expect(positions).toContain('<strong className="num">{tokens(cash ?? 0n)}</strong>');
    expect(positions).toContain("{base ? tokens(base.usdc) : \"Checking…\"}");
    expect(read("app/earn/page.tsx")).toContain("{nav ? tokens(nav.nav) : \"Unavailable\"}");
    expect(read("app/status/page.tsx")).toContain("{nav ? tokens(nav.nav) : \"-\"}");
  });

  it("says what a visitor needs before a wallet is asked for anything, and how many sponsored accounts are left", () => {
    expect(read("features/buffer/config.ts")).toContain("To try it you need a Solana wallet set to devnet: the Phantom, Solflare or Backpack extension on a computer. On a phone, open this page inside the wallet app’s browser (not yet tried). The wallet needs no SOL. Test USDC comes from the faucet on the Positions page.");
    for (const page of ["app/page.tsx", "app/how/page.tsx", "app/positions/page.tsx", "app/buy/[asset]/page.tsx"]) expect(read(page), page).toContain("<Needs />");
    const ui = read("components/ui.tsx");
    expect(ui).toMatch(/const left = sponsoredLine\(useSponsor\(\)\?\.opensLeftToday\);/);
    // Beside the open-account control, and the control is off when none is left.
    const positions = read("app/positions/page.tsx");
    expect(positions).toContain("const noneLeft = opening && opensLeft === 0;");
    expect(positions).toMatch(/const valid = [^;]*!noneLeft/);
    expect(positions).toContain("{sponsoredLine(opensLeft)}");
    // The dialog says where the devnet switch is, and that a phone is untried.
    const dialog = read("components/wallet-dialog.tsx");
    expect(dialog).toContain("Where the devnet switch is.");
    expect(dialog).toContain("That path has not been tried yet.");
  });

  it("does not show a visitor without a wallet a fault, and calls nothing real a demonstration", () => {
    const earn = read("app/earn/page.tsx");
    expect(earn).toContain('!account.authenticated ? "Connect a wallet to see your share"');
    for (const file of PAGES) expect(read(file), file).not.toMatch(/\bdemo\b|demonstration|\bAI\b/);
  });
});
