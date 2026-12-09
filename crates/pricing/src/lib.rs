//! Buffer's off-chain maths. Nothing here runs on chain: the program only
//! checks that what the service posts stays inside its bounds.
//!
//! * [`black76`]: undiscounted Black-76 calls, puts and deltas on a forward.
//! * [`vol`]: realised and exponentially weighted volatility from closes.
//! * [`cap`]: the cap a pool can quote for a buffer, and the forward drift.
//! * [`mark`]: the value of an open position before expiry.
//!
//! All amounts are per unit of notional, with the strike at 1 unless a
//! function says otherwise. `fixtures/golden.json` holds vectors the
//! TypeScript client (`clients/buffer/src/mark.ts`) must reproduce.

pub mod black76;
pub mod cap;
pub mod mark;
pub mod vol;
