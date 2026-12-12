import { Compare } from "@/components/payoff.tsx";
import { Card, Shell } from "@/components/ui.tsx";

export default function How() {
  return (
    <Shell>
      <div className="intro">
        <h1>How it works</h1>
        <p className="lede">A position is a 30-day agreement in USDC about the price of SOL or bitcoin. You never hold the asset.</p>
      </div>
      <Compare />
      <Card title="What you get back" wide>
        <table>
          <thead>
            <tr>
              <th>At expiry the asset is</th>
              <th>You get</th>
              <th>On $100 with a 10% buffer and an 11.2% cap</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>up more than the cap</td>
              <td>your amount plus the cap</td>
              <td className="num">up 30%: $111.20</td>
            </tr>
            <tr>
              <td>up less than the cap</td>
              <td>your amount plus the asset&apos;s gain</td>
              <td className="num">up 5%: $105.00</td>
            </tr>
            <tr>
              <td>down, inside the buffer</td>
              <td>your amount, in full</td>
              <td className="num">down 8%: $100.00</td>
            </tr>
            <tr>
              <td>down beyond the buffer</td>
              <td>your amount less the fall beyond the buffer</td>
              <td className="num">down 25%: $85.00</td>
            </tr>
          </tbody>
        </table>
        <p className="muted">There is no fee and no premium. The cap is what you give up for the buffer, and it is shown before you buy.</p>
      </Card>
      <Card title="Step by step" wide>
        <div className="prose" style={{ maxWidth: "none" }}>
          <p>1. On a configured network, sign in by email and connect an embedded Solana wallet.</p>
          <p>2. Deposit USDC from that wallet with one signature. USDC stays in a vault on Solana that only the program can move.</p>
          <p>3. Pick an asset and a buffer. The cap moves with the market until you buy. Your cap is then fixed.</p>
          <p>4. The pool sets aside your largest possible gain at that moment. It cannot owe you more than it holds for you.</p>
          <p>5. You can ask to exit early. The pool fills at its estimate of the position&apos;s value if that meets your minimum.</p>
          <p>6. At 16:00 UTC on the last day the price is averaged over the final 30 minutes and the position settles into cash by itself.</p>
          <p>7. Withdraw to your wallet. Money you deposited is paid at once. Gains, and a second withdrawal before the next checkpoint, are paid after that checkpoint. The target interval is one hour.</p>
        </div>
      </Card>
      <Card title="What can go wrong" wide>
        <div className="prose" style={{ maxWidth: "none" }}>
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
