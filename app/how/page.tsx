import { Compare } from "@/components/payoff.tsx";
import { Card, Shell } from "@/components/ui.tsx";

export default function How() {
  return (
    <Shell>
      <div className="intro">
        <h1>How it works</h1>
        <p className="lede">A position tracks a price for 30 days and pays out in USDC. You never hold the asset. Practice mode also lets you try a 10% buffer on the Tesla xStock token. This option is unavailable on the configured network.</p>
      </div>
      <Compare />
      <Card title="On a configured network" wide>
        <ol className="steps">
          <li>Sign in by email and connect an embedded Solana wallet.</li>
          <li>Deposit USDC from that wallet with one signature. USDC stays in a vault on Solana that only the program can move.</li>
          <li>Choose SOL with a 10% buffer or bitcoin with a 5% buffer. The gain cap moves with the market until you buy. Your cap is then fixed.</li>
          <li>The pool sets aside your largest possible gain at that moment. It cannot owe you more than it holds for you.</li>
          <li>You can ask to exit early. The pool fills at its estimate of the position&apos;s value if that meets your minimum.</li>
          <li>At 16:00 UTC on the last day the price is averaged over the final 30 minutes and the position settles into cash by itself.</li>
          <li>Withdraw to your wallet. Money you deposited is paid at once. Gains, and a second withdrawal before the next checkpoint, are paid after that checkpoint. The target interval is one hour.</li>
        </ol>
      </Card>
      <Card title="What can go wrong" wide>
        <div className="risks">
          <p>
            <strong>You can lose money.</strong> If the asset falls further than the buffer, you take the loss beyond it. At a 10% buffer a 40% fall costs you 30%.
          </p>
          <p>
            <strong>Your gain is capped.</strong> If the asset doubles you still get only the cap.
          </p>
          <p>
            <strong>The prices come from one reporter.</strong> A service posts CoinGecko prices to the program, which limits how far a post can move and how
            old a price may be, but trusts the reporter inside those limits. Prices can be seconds to a minute behind the market. A mainnet version would
            settle on a second source.
          </p>
          <p>
            <strong>If the price feed stops.</strong> Nothing can be bought on a stale price. If the settlement price cannot be sampled for a day after
            expiry, every position in that series gets its full amount back.
          </p>
          <p>
            <strong>Trading runs in a rollup.</strong> Balances are saved to Solana at checkpoints. If the rollup were lost, accounts return to the last
            checkpoint. Withdrawals already paid are not paid twice, and anything after the checkpoint is undone.
          </p>
          <p>
            <strong>This is a test preview.</strong> The program has not been audited. A product like this is regulated in most places and is not
            offered to anyone here.
          </p>
        </div>
      </Card>
    </Shell>
  );
}
