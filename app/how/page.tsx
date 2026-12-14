import { Compare } from "@/components/payoff.tsx";
import { Card, Needs, Shell } from "@/components/ui.tsx";

export default function How() {
  return (
    <Shell>
      <div className="intro">
        <h1>How it works</h1>
        <p className="lede">A position tracks a price for 30 days and pays out in test USDC. You never hold the asset. Everything here runs on Solana devnet with test tokens that have no value.</p>
        <Needs />
      </div>
      <Compare />
      <Card title="Step by step" wide>
        <ol className="steps">
          <li>Connect a Solana wallet set to devnet. It needs no SOL: a sponsor pays the Solana network fees and the rent of your account, and the rollup charges no network fee. The sponsor opens a limited number of new accounts each UTC day.</li>
          <li>Get 1,000 test USDC from the faucet on the Positions page.</li>
          <li>Deposit test USDC from that wallet with one signature. The first deposit opens your account and must be at least 20 test USDC. The test USDC stays in a vault on Solana that only the program can move.</li>
          <li>Choose SOL with a 10% buffer or bitcoin with a 5% buffer. The gain cap is priced by the service’s model and moves with the market until you buy. Your cap is then fixed. Nothing is charged when you buy: the cap on offer is lower than the cap the model calls fair, and that difference is how the pool is paid.</li>
          <li>The pool sets aside your largest possible gain at that moment. It cannot owe you more than it holds for you.</li>
          <li>You can ask to exit early. The service fills at its model&apos;s estimate of the position&apos;s value less the exit spread, if that meets your minimum. Buying and leaving at once returns less than you paid.</li>
          <li>At 16:00 UTC on the last day the price is averaged over the final 30 minutes and the position settles into cash by itself.</li>
          <li>Withdraw to your wallet. Your first request can pay out as soon as Solana records it. Gains and repeat withdrawals wait for the next checkpoint; the Positions page shows when it may run.</li>
          <li>Close the empty account when you are done. Its rent goes back to the sponsor that paid it.</li>
        </ol>
      </Card>
      <Card title="What can go wrong" wide>
        <div className="risks">
          <p>
            <strong>You can lose money.</strong> The buffer absorbs the first part of a fall. It is not a floor. If the asset falls further than the buffer, you take the loss beyond it. At a 10% buffer a 40% fall costs you 30%.
          </p>
          <p>
            <strong>Your gain is capped.</strong> If the asset doubles you still get only the cap.
          </p>
          <p>
            <strong>The prices come from one reporter.</strong> A service posts CoinGecko prices to the program, which limits how far a post can move and how
            old a price may be, but trusts the reporter inside those limits. The source quote can be up to 2 minutes old when it is posted. A mainnet
            version would settle on a second source.
          </p>
          <p>
            <strong>If the price feed stops.</strong> Nothing can be bought on a stale price. If the settlement price cannot be sampled for a day after
            expiry, every position in that series gets its full amount back. If the service&apos;s fee account runs dry, buying, exits and withdrawals
            pause until it is topped up.
          </p>
          <p>
            <strong>Trading runs in a rollup.</strong> Balances are saved to Solana at checkpoints. If the rollup were lost, accounts return to the last
            checkpoint. Withdrawals already paid are not paid twice, and anything after the checkpoint is undone.
          </p>
          <p>
            <strong>This is a devnet test.</strong> The tokens have no value and the program has not been audited. A product like this is regulated
            in most places and is not offered to anyone here.
          </p>
        </div>
      </Card>
    </Shell>
  );
}
